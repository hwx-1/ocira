import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  EDITOR_MIGRATION_SOURCES, isEditorMigrationDeviceValue, PROJECT_CONVERSATION_ARCHIVE_FORMAT,
  PROJECT_CONVERSATION_ARCHIVE_VERSION, type EditorMigrationDeviceChange as Change,
  type EditorMigrationDeviceState as Device, type EditorMigrationItem as Item,
  type EditorMigrationPreview as Preview, type EditorMigrationReceipt as Receipt,
  type EditorMigrationReviewItem as Review, type EditorMigrationSourceRequest as Source,
  type EditorMigrationValue as Value, type ProjectConversation,
} from "@myagent/protocol-sdk";
import type { DaemonDatabase } from "../db/sqlite.js";
import { scanEditorSources, type EditorSourceScan } from "./editor-migration-sources.js";
import { parseProjectConversationArchive, snapshotFingerprint } from "./project-conversation-archive.js";

const maxItems = 1000;
const localPath = z.string().min(1).max(4096).refine(p => path.isAbsolute(p) && !/[\0\r\n]/.test(p) && !/^[\\/]{2}/.test(p));
const sourceSchema = z.object({
  source: z.enum(EDITOR_MIGRATION_SOURCES), root: localPath.optional(),
  preferences: z.boolean().optional(), projects: z.boolean().optional(),
  history: z.boolean().optional(), historyProjectPath: localPath.optional(), rules: z.boolean().optional(),
}).strict().refine(s => s.history || !s.historyProjectPath);
const deviceSchema = z.object({
  values: z.record(z.string().max(80), z.union([z.number().finite(), z.string().max(512), z.boolean(), z.null()]))
    .refine(values => Object.keys(values).length <= 64),
  explicit: z.array(z.string().max(80)).max(64)
}).strict().optional();
const uuid = z.string().uuid();
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const expired = () => new Error("来源、项目或偏好已变更，或预览已过期。请重新扫描并确认。");
const invalid = () => new Error("无效的导入选择，请重新预览");
const shortcut = (key: string) => key.startsWith("shortcut:");
function matches(key: string, a: Value | undefined, b: Value | undefined) {
  return shortcut(key) && typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
type Candidate = { item: Item; text?: string; conversation?: ProjectConversation; fingerprint?: string };
type Plan = {
  sources: Source[]; device?: Device; expiresAt: number; fingerprints: Map<string, string>;
  items: Map<string, Item>;
};
type ProjectEvent = { type: "project.added"; path: string; name: string } | { type: "project.removed"; path: string };
type Effect = { id: string } & (
  | { type: "device"; change: Change }
  | { type: "project"; project: { path: string; name: string; createdAt: number } }
  | { type: "history"; projectPath: string; snapshotId: string; fingerprint: string }
  | { type: "review"; reviewId: string; fingerprint: string }
);
type Batch = { receipt: Receipt; effects: Effect[] };
type BatchRow = { receipt: string; effects: string; selection_hash: string };

function finalize(receipt: Receipt) {
  const count = (status: Receipt["details"][number]["status"]) => receipt.details.filter(d => d.status === status).length;
  receipt.added = count("added");
  receipt.failed = count("failed");
  receipt.skipped = count("skipped");
  receipt.undone = count("undone");
  receipt.devicePending = Boolean(receipt.deviceChanges?.length);
  return receipt;
}

function localProject(raw?: string) {
  if (!raw || !localPath.safeParse(raw).success) return;
  try {
    const real = fs.realpathSync.native(raw);
    const stat = fs.statSync(real);
    if (!stat.isDirectory() || real === path.parse(real).root || real === os.homedir()) return;
    return { real, identity: [real, stat.dev, stat.ino] };
  } catch { return; }
}

function prepareHistory(conversation: ProjectConversation) {
  const item = parseProjectConversationArchive({
    format: PROJECT_CONVERSATION_ARCHIVE_FORMAT, version: PROJECT_CONVERSATION_ARCHIVE_VERSION,
    exportedAt: 0, projectName: "Editor", conversations: [conversation]
  }).conversations[0];
  if (item.kind !== "chat" || item.messages.some(message => message.role === "system")) throw invalid();
  return item;
}

/** No staged source bodies on disk or in the webview. A short-lived token only retains
 * fingerprints, destinations, display metadata and the user's explicitly selected sources.
 * Re-read only sources with selected rows at commit. Persist the receipt in the same
 * SQLite transaction as the created rows, so a lost response can safely be replayed. */
export class EditorMigrationService {
  private readonly plans = new Map<string, Plan>();
  constructor(private readonly db: DaemonDatabase, private readonly scan = scanEditorSources) {}

  async request(method: string, params: unknown, notify?: (event: ProjectEvent) => void) {
    switch (method) {
      case "migration.preview": {
        const input = z.object({ sources: z.array(sourceSchema).min(1).max(3), device: deviceSchema }).strict().parse(params);
        if (new Set(input.sources.map(s => s.source)).size !== input.sources.length) throw invalid();
        return this.preview(input.sources, input.device);
      }
      case "migration.apply": {
        const { token, ids, device } = z.object({
          token: uuid, ids: z.array(z.string().length(64)).min(1).max(maxItems), device: deviceSchema
        }).strict().parse(params);
        return this.apply(token, ids, device, notify);
      }
      case "migration.deviceResult": {
        const input = z.object({
          batchId: uuid, operation: z.enum(["apply", "undo"]), failedKeys: z.array(z.string().max(80)).max(32)
        }).strict().parse(params);
        return this.db.db.transaction(() => this.ack(input.batchId, input.operation, input.failedKeys)).immediate();
      }
      case "migration.undo": {
        const input = z.object({ batchId: uuid, device: deviceSchema }).strict().parse(params);
        const events: ProjectEvent[] = [];
        const receipt = this.db.db.transaction(() => this.undo(input.batchId, input.device, events)).immediate();
        events.forEach(event => notify?.(event));
        return receipt;
      }
      case "migration.receipts": {
        z.object({}).strict().parse(params);
        const receipts: Receipt[] = [];
        let bytes = 0;
        const rows = this.db.db.prepare("SELECT receipt FROM editor_migration_batches ORDER BY rowid DESC LIMIT 20");
        for (const row of rows.iterate() as Iterable<{ receipt: string }>) {
          bytes += Buffer.byteLength(row.receipt) + 1;
          if (bytes > 2 * 1024 * 1024) break;
          receipts.push(JSON.parse(row.receipt) as Receipt);
        }
        return receipts;
      }
      case "migration.review": {
        z.object({}).strict().parse(params);
        return this.review();
      }
      case "migration.dismiss": {
        const { id } = z.object({ id: uuid }).strict().parse(params);
        return { deleted: this.db.db.prepare("DELETE FROM editor_migration_review WHERE id=?").run(id).changes > 0 };
      }
      default:
        // The old scan/import RPCs could run without explicit source consent, activate
        // skills and append imported text to live chats. They must not remain a bypass.
        throw new Error("旧版迁移接口已停用，请在本机设置中重新选择来源");
    }
  }

  private review() {
    const rows = this.db.db.prepare(`SELECT id, title, source, kind, project_path AS projectPath, content AS text
      FROM editor_migration_review ORDER BY rowid DESC LIMIT 501`).all() as Review[];
    const items = rows.map(row => ({ ...row, projectPath: row.projectPath ?? undefined }));
    if (items.length > 500 || Buffer.byteLength(JSON.stringify(items)) > 2 * 1024 * 1024) {
      throw new Error("待复核队列已满，请先清理再试");
    }
    return items;
  }

  private candidates(scans: EditorSourceScan[], sources: Source[], device?: Device) {
    const byId = new Map<string, Candidate>();
    // Preference-only previews must not probe project directories (including disconnected mounts).
    const projects = scans.some(scan => scan.items.some(item => item.projectPath)) ? this.db.listProjects() : [];
    const registered = new Map(projects.map(p => [localProject(p.path)?.real ?? p.path, p.path]));
    const offered = new Set<string>();
    const deviceKeys = new Map<string, Item>();
    const shortcuts = new Map<string, Item>();
    const known = new Set<string>();
    for (const scan of scans) {
      const request = sources.find(s => s.source === scan.source);
      if (!request || scan.status !== "ok") continue;
      for (const raw of scan.items) {
        const { kind, key } = raw;
        if ((kind === "history" && !request.history) || ((kind === "skill" || kind === "rule") && !request.rules)
          || (kind === "project" && request.projects === false)
          || ((kind === "preference" || kind === "shortcut") && request.preferences === false)) continue;
        const project = localProject(raw.projectPath);
        const projectPath = project ? registered.get(project.real) ?? project.real : undefined;
        const id = hash([scan.source, raw, project?.identity, projectPath]);
        if (byId.has(id)) continue;
        if (byId.size >= maxItems) throw new Error("迁移项目过多，请分来源扫描");
        const item: Item = {
          id, source: scan.source, kind, title: raw.title.slice(0, 256), profile: raw.profile,
          projectPath, status: "new", selected: false
        };
        const candidate: Candidate = { item };
        byId.set(id, candidate);
        const skip = (reason: string, status: Item["status"] = "unsupported") => {
          item.status = status; item.reason = reason; item.selected = false;
        };
        if (raw.unsupported) { skip(raw.unsupported); continue; }
        if (raw.projectPath && !project) { skip("项目路径不存在或不可用"); continue; }
        if (kind === "preference" || kind === "shortcut") {
          if (key === "model" || key === "reasoningEffort") {
            item.key = key;
            item.value = raw.value;
            skip("模型与推理档位需在 Ocira 中确认对应线路，不自动设置"); continue;
          }
          if (!key || (kind === "shortcut") !== shortcut(key) || raw.value == null
            || !isEditorMigrationDeviceValue(key, raw.value)) { skip("不兼容的偏好或快捷键"); continue; }
          item.key = key; item.value = raw.value;
          if (!device || !Object.hasOwn(device.values, key) || !isEditorMigrationDeviceValue(key, device.values[key])) {
            skip("本机未提供可兼容的当前设置"); continue;
          }
          item.current = device.values[key];
          if (matches(key, raw.value, item.current)) { skip("与当前设置相同", "existing"); continue; }
          if (shortcut(key) && raw.value && Object.entries(device.values).some(([id, binding]) =>
            shortcut(id) && id !== key && matches(key, raw.value, binding))) {
            skip("该组合键已分配给其他命令，请先在快捷键设置中解除冲突"); continue;
          }
          const prior = deviceKeys.get(key);
          const binding = shortcut(key) && raw.value ? String(raw.value).toLowerCase() : "";
          const other = binding ? shortcuts.get(binding) : undefined;
          if (prior && matches(key, prior.value, raw.value)) {
            skip("其他来源已有相同选项", "existing"); continue;
          }
          if (prior || other) {
            const reason = "不同来源的设置冲突，请只选择一项";
            for (const previous of [prior, other]) {
              if (previous) { previous.status = "conflict"; previous.reason = reason; previous.selected = false; }
            }
            skip(reason, "conflict");
          } else if (device.explicit.includes(key)) skip("已设置本机偏好，勾选后才替换", "conflict");
          else item.selected = true;
          deviceKeys.set(key, item);
          if (binding) shortcuts.set(binding, item);
        } else if (kind === "project") {
          if (!projectPath) { skip("缺少项目目录"); continue; }
          item.key = projectPath;
          if (registered.has(project!.real)) skip("已登记此项目", "existing");
          else if (offered.has(projectPath)) byId.delete(id);
          else { item.selected = true; offered.add(projectPath); }
        } else if (kind === "history") {
          if (!projectPath || !raw.conversation) { skip("历史缺少明确的项目归属"); continue; }
          try {
            candidate.conversation = prepareHistory(raw.conversation);
            candidate.fingerprint = snapshotFingerprint(candidate.conversation);
          } catch { skip("此对话格式或大小不受支持"); continue; }
          const ref = hash([projectPath, candidate.fingerprint]);
          if (known.has(ref) || this.db.projectConversationFingerprints(projectPath, [{ fingerprint: candidate.fingerprint }]).size) {
            skip("已存在相同对话快照", "existing");
          }
          known.add(ref);
        } else {
          if (!raw.text?.trim() || Buffer.byteLength(raw.text) > 128 * 1024) { skip("规则或技能文本为空或过大"); continue; }
          candidate.fingerprint = hash([kind, projectPath, raw.text]);
          candidate.text = raw.text;
          if (known.has(candidate.fingerprint) || this.db.db.prepare("SELECT 1 FROM editor_migration_review WHERE fingerprint=?").get(candidate.fingerprint)) {
            skip("相同内容已在待复核列表", "existing");
          }
          known.add(candidate.fingerprint);
        }
      }
    }
    for (const { item } of byId.values()) {
      if (item.kind === "history" && item.status === "new" && item.projectPath && !offered.has(item.projectPath)
        && !this.db.getProject(item.projectPath)) {
        item.status = "unsupported"; item.reason = "请先登记目标项目或同时选择项目导入";
      }
    }
    return byId;
  }

  private async preview(sources: Source[], device?: Device): Promise<Preview> {
    const scans = await this.scan(sources);
    const rows = this.candidates(scans, sources, device);
    const token = randomUUID();
    const expiresAt = Date.now() + 600_000;
    for (const [id, plan] of this.plans) if (plan.expiresAt <= Date.now()) this.plans.delete(id);
    if (this.plans.size >= 8) this.plans.delete(this.plans.keys().next().value!);
    const items = new Map([...rows].map(([id, row]) => [id, row.item]));
    if (Buffer.byteLength(JSON.stringify([...items.values()])) > 2 * 1024 * 1024) {
      throw new Error("预览内容过大，请分来源扫描");
    }
    this.plans.set(token, {
      sources, device, expiresAt, items, fingerprints: new Map(scans.map(scan => [scan.source, scan.fingerprint])),
    });
    return { token, expiresAt, items: [...items.values()], sources: scans.map(({ source, status, warnings }) => ({source, status, warnings})) };
  }

  private replay(token: string, selection: string): Receipt | undefined {
    const prior = this.db.db.prepare("SELECT receipt, selection_hash FROM editor_migration_batches WHERE preview_hash=?")
      .get(hash(token)) as BatchRow | undefined;
    if (!prior) return;
    const receipt = JSON.parse(prior.receipt) as Receipt;
    if (prior.selection_hash !== selection || receipt.undoneAt) throw expired();
    return receipt;
  }

  private async apply(token: string, ids: string[], device?: Device, notify?: (event: ProjectEvent) => void) {
    const selection = hash([...ids].sort());
    const previous = this.replay(token, selection);
    if (previous) return previous;
    const plan = this.plans.get(token);
    if (!plan || plan.expiresAt <= Date.now()) throw expired();
    const chosen = new Set(ids);
    if (chosen.size !== ids.length || ids.some(id => !plan.items.has(id) || !["new", "conflict"].includes(plan.items.get(id)!.status))) throw invalid();
    const requests = plan.sources.filter(req => ids.some(id => plan.items.get(id)!.source === req.source));
    const scans = await this.scan(requests);
    const events: ProjectEvent[] = [];
    const receipt = this.db.db.transaction(() => {
      const prior = this.replay(token, selection);
      if (prior) return prior;
      if (plan.expiresAt <= Date.now() || scans.length !== requests.length ||
        scans.some(s => s.status !== "ok" || s.fingerprint !== plan.fingerprints.get(s.source))) throw expired();
      const rows = this.candidates(scans, requests, device);
      const selected = ids.map(id => {
        const row = rows.get(id);
        const old = plan.items.get(id)!;
        if (!row || row.item.status === "unsupported" || old.current !== row.item.current ||
          ((old.kind === "preference" || old.kind === "shortcut") &&
            plan.device?.explicit.includes(old.key!) !== device?.explicit.includes(old.key!))) throw expired();
        return row;
      }).sort((a, b) => Number(b.item.kind === "project") - Number(a.item.kind === "project"));
      const receipt: Receipt = { batchId: randomUUID(), createdAt: Date.now(), added: 0, failed: 0, skipped: 0, undone: 0, details: [], projects: [] };
      const effects: Effect[] = [];
      const keys = new Set<string>();
      const bindings = new Set<string>();
      for (const { item, conversation, text, fingerprint } of selected) {
        const { id, projectPath, key, kind, value } = item;
        // An editor's conversation title is often the first line of the user's message.
        // Don't leave a second copy in receipts after the snapshot has been deleted.
        const title = kind === "history" ? item.source + " · 只读对话快照" : item.title;
        if (item.status === "existing") {
          receipt.details.push({ id, title, status: "skipped", reason: item.reason });
          continue;
        }
        if (kind === "preference" || kind === "shortcut") {
          const binding = shortcut(key!) && value ? String(value).toLowerCase() : "";
          if (keys.has(key!) || (binding && bindings.has(binding))) throw invalid();
          keys.add(key!);
          if (binding) bindings.add(binding);
          const change: Change = { key: key!, before: device!.explicit.includes(key!) ? item.current! : null, after: value! };
          effects.push({ type: "device", id, change });
          (receipt.deviceChanges ??= []).push(change);
          receipt.details.push({ id, title, status: "skipped", reason: "等待本机确认" });
          continue;
        }
        if (kind === "project") {
          if (!projectPath || this.db.getProject(projectPath)) throw expired();
          const name = path.basename(projectPath);
          this.db.db.prepare("INSERT INTO projects(path, name, created_at) VALUES (?, ?, ?)").run(projectPath, name, receipt.createdAt);
          effects.push({ type: "project", id, project: { path: projectPath, name, createdAt: receipt.createdAt } });
          events.push({ type: "project.added", path: projectPath, name });
          receipt.projects.push(projectPath);
        } else if (kind === "history") {
          if (!projectPath || !this.db.getProject(projectPath)) throw new Error("请同时选择对话所属的项目");
          const stored = this.db.storeProjectConversationSnapshots(projectPath, [{ fingerprint: fingerprint!, conversation: conversation! }]);
          if (stored.added !== 1) throw expired();
          const snapshot = this.db.db.prepare("SELECT id FROM project_conversation_snapshots WHERE project_path=? AND fingerprint=?")
            .get(projectPath, fingerprint) as { id: string };
          effects.push({ type: "history", id, projectPath, snapshotId: snapshot.id, fingerprint: fingerprint! });
        } else {
          const reviewId = randomUUID();
          this.db.db.prepare(`INSERT INTO editor_migration_review(id, fingerprint, source, kind, title, project_path, content)
            VALUES (?, ?, ?, ?, ?, ?, ?)`).run(reviewId, fingerprint, item.source, kind, title, projectPath ?? null, text);
          effects.push({ type: "review", id, reviewId, fingerprint: fingerprint! });
        }
        receipt.details.push({ id, title, status: "added" });
      }
      if (effects.some(effect => effect.type === "review")) this.review(); // includes escaped payload and row caps; rollback on overflow
      if (Buffer.byteLength(JSON.stringify(receipt)) > 1024 * 1024) throw new Error("批次过大，请分批选择");
      this.db.db.prepare("INSERT INTO editor_migration_batches(id, preview_hash, selection_hash, receipt, effects) VALUES (?, ?, ?, ?, ?)")
        .run(receipt.batchId, hash(token), selection, JSON.stringify(finalize(receipt)), JSON.stringify(effects));
      return receipt;
    }).immediate();
    this.plans.delete(token);
    events.forEach(event => notify?.(event));
    return receipt;
  }

  private batch(id: string): Batch {
    const row = this.db.db.prepare("SELECT receipt, effects FROM editor_migration_batches WHERE id=?").get(id) as BatchRow | undefined;
    if (!row) throw new Error("本机未找到该迁移批次");
    return { receipt: JSON.parse(row.receipt), effects: JSON.parse(row.effects) };
  }

  private update({ receipt, effects }: Batch) {
    this.db.db.prepare("UPDATE editor_migration_batches SET receipt=?, effects=? WHERE id=?")
      .run(JSON.stringify(finalize(receipt)), JSON.stringify(effects), receipt.batchId);
    return receipt;
  }

  private ack(batchId: string, operation: "apply" | "undo", failed: string[]) {
    const batch = this.batch(batchId);
    const { receipt } = batch;
    if ((operation === "undo") !== Boolean(receipt.undoneAt)) throw expired();
    if (!receipt.devicePending) return receipt; // transport retry, never settle a key twice
    const keys = new Set(receipt.deviceChanges?.map(change => change.key));
    if (failed.some(key => !keys.has(key))) throw invalid();
    batch.effects = batch.effects.filter(effect => {
      if (effect.type !== "device" || !keys.has(effect.change.key)) return true;
      const detail = receipt.details.find(row => row.id === effect.id)!;
      if (failed.includes(effect.change.key)) {
        detail.status = "failed";
        detail.reason = "本机设置已变化、存在冲突或无法保存";
        return false;
      }
      detail.status = operation === "apply" ? "added" : "undone";
      delete detail.reason;
      return operation === "apply";
    });
    delete receipt.deviceChanges;
    return this.update(batch);
  }

  private canUnregister(p: string) {
    // Never strand a new chat, task, memory, automation, snapshot, or a later review item.
    const references = [
      ...["tasks", "sessions", "jobs"].map(table => [table, "workspace_path"]),
      ...["project_conversation_snapshots", "editor_migration_review", "chat_sessions", "groups", "memories", "bots",
        "workers", "runs", "bot_automations", "bot_runs"].map(table => [table, "project_path"])
    ];
    return !references.some(([table, col]) => this.db.db.prepare(`SELECT 1 FROM ${table} WHERE ${col}=? LIMIT 1`).get(p));
  }

  private undo(batchId: string, device: Device | undefined, events: ProjectEvent[]) {
    const batch = this.batch(batchId);
    const { receipt, effects } = batch;
    if (receipt.undoneAt) return receipt;
    receipt.undoneAt = Date.now();
    receipt.projects = [];
    delete receipt.deviceChanges;
    const titles = new Map(receipt.details.map(detail => [detail.id, detail.title]));
    receipt.details = [];
    // The created project is always first in the write set, and removed last.
    for (const effect of [...effects].reverse()) {
      const { id } = effect;
      const title = titles.get(id)!;
      let removed = false;
      if (effect.type === "project") {
        const { path: p, name, createdAt } = effect.project;
        if (this.canUnregister(p)) {
          removed = this.db.db.prepare("DELETE FROM projects WHERE path=? AND name=? AND created_at=?")
            .run(p, name, createdAt).changes === 1;
          if (removed) events.push({ type: "project.removed", path: p });
        }
      } else if (effect.type === "history") {
        const snapshot = this.db.readImportedProjectConversation(effect.projectPath, effect.snapshotId);
        if (snapshot && snapshotFingerprint(snapshot) === effect.fingerprint) {
          removed = this.db.deleteImportedProjectConversation(effect.projectPath, effect.snapshotId);
        }
      } else if (effect.type === "review") {
        removed = this.db.db.prepare("DELETE FROM editor_migration_review WHERE id=? AND fingerprint=?")
          .run(effect.reviewId, effect.fingerprint).changes === 1;
      } else {
        const { key, before, after } = effect.change;
        if (device && matches(key, device.values[key], after)) {
          (receipt.deviceChanges ??= []).push({ key, before: device.explicit.includes(key) ? after : null, after: before });
          receipt.details.push({ id, title, status: "skipped", reason: "等待本机确认" });
          continue;
        }
      }
      receipt.details.push(removed ? { id, title, status: "undone" }
        : { id, title, status: "skipped", reason: "已修改、已移除或正被其他数据使用，未更改" });
    }
    batch.effects = effects.filter(effect => effect.type === "device" && receipt.deviceChanges?.some(c => c.key === effect.change.key));
    return this.update(batch);
  }
}
