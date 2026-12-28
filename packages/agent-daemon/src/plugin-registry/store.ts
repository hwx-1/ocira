import { grantTransition, reviewedGrants } from "./permission-transitions.js";
import { assertDeploymentContent, assertLaunchPermissions, missingLaunchPermissions } from "./activation.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import type {
  PluginAuditAction,
  PluginAuditEntry,
  PluginPermissionGrant,
  PluginRecordView,
  PluginSourceRef,
  WorkspaceTrustRecord
} from "@myagent/protocol-sdk/plugin-kernel";

/** 只依赖 better-sqlite3/bun:sqlite 共同实现的最小接口。 */
export interface PluginDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...args: unknown[]): unknown;
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
  };
  transaction?<T>(fn: (...args: unknown[]) => T): (...args: unknown[]) => T;
}

interface PluginRow {
  id: string;
  manifest_id: string;
  fingerprint: string;
  manifest_json: string;
  source_json: string;
  project_path: string | null;
  enabled: number;
  priority: number;
  pinned_json: string;
  permissions_json: string;
  compatibility_json: string | null;
  diagnostics_json: string | null;
  status: string;
  installed_at: number | null;
  updated_at: number;
}

interface WorkspaceRow {
  project_path: string;
  trusted: number;
  updated_at: number;
  trusted_at: number | null;
}

interface SourceTrustRow {
  project_path: string;
  source_key: string;
  fingerprint: string;
  trusted: number;
  updated_at: number;
}

export interface AuditInput {
  pluginId?: string;
  projectPath?: string;
  action: PluginAuditAction;
  decision?: PluginAuditEntry["decision"];
  permission?: PluginAuditEntry["permission"];
  summary: string;
  metadata?: Record<string, unknown>;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS plugin_v2_records (
    id TEXT PRIMARY KEY,
    manifest_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    manifest_json TEXT NOT NULL,
    source_json TEXT NOT NULL,
    project_path TEXT,
    enabled INTEGER NOT NULL DEFAULT 0,
    priority INTEGER NOT NULL DEFAULT 0,
    pinned_json TEXT NOT NULL DEFAULT '[]',
    permissions_json TEXT NOT NULL DEFAULT '[]',
    compatibility_json TEXT NOT NULL DEFAULT '{}',
    diagnostics_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'discovered',
    installed_at INTEGER,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_plugin_v2_project ON plugin_v2_records(project_path);

  CREATE TABLE IF NOT EXISTS plugin_workspace_trust (
    project_path TEXT PRIMARY KEY,
    trusted INTEGER NOT NULL DEFAULT 0,
    trusted_at INTEGER,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS plugin_source_trust (
    project_path TEXT NOT NULL,
    source_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    trusted INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(project_path, source_key)
  );

  CREATE TABLE IF NOT EXISTS plugin_runtime_values (
    plugin_id TEXT NOT NULL REFERENCES plugin_v2_records(id) ON DELETE CASCADE,
    project_path TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY(plugin_id, project_path, key)
  );
  CREATE TRIGGER IF NOT EXISTS plugin_runtime_values_removed AFTER DELETE ON plugin_v2_records
  BEGIN DELETE FROM plugin_runtime_values WHERE plugin_id = OLD.id; END;
  CREATE TRIGGER IF NOT EXISTS plugin_runtime_values_changed AFTER UPDATE OF fingerprint ON plugin_v2_records
  WHEN NEW.fingerprint <> OLD.fingerprint
  BEGIN DELETE FROM plugin_runtime_values WHERE plugin_id = OLD.id; END;
  CREATE TABLE IF NOT EXISTS plugin_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    plugin_id TEXT,
    project_path TEXT,
    action TEXT NOT NULL,
    decision TEXT NOT NULL DEFAULT 'recorded',
    permission TEXT,
    summary TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS idx_plugin_audit_at ON plugin_audit_log(at DESC);
`;

function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function normalizeProjectPath(value: string): string {
  const resolved = value.replaceAll("\\", "/").replace(/\/+$/, "");
  return resolved || "/";
}

function canonicalPath(value: string): string {
  let resolved = path.resolve(value);
  // A removed config under /var or another symlinked parent must still
  // match the physical path persisted by the original scan.
  let base = resolved;
  while (true) {
    try {
      resolved = path.join(fs.realpathSync(base), path.relative(base, resolved));
      break;
    } catch {
      if (base === path.dirname(base)) break;
      base = path.dirname(base);
    }
  }
  const normalized = resolved.replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isSameOrAncestor(root: string, candidate: string): boolean {
  return root === candidate || candidate.startsWith(`${root}/`);
}

export interface PermissionDeclarationDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

function permissionSignature(request: PluginRecordView["manifest"]["permissions"][number]): string {
  return JSON.stringify({
    permission: request.permission,
    paths: [...(request.paths ?? [])].sort(),
    hosts: [...(request.hosts ?? [])].sort(),
    commands: [...(request.commands ?? [])].sort(),
    envKeys: [...(request.envKeys ?? [])].sort()
  });
}

export function diffPermissionDeclarations(
  before: PluginRecordView["manifest"]["permissions"],
  after: PluginRecordView["manifest"]["permissions"]
): PermissionDeclarationDiff {
  const beforeByType = new Map(before.map((p) => [p.permission, p]));
  const afterByType = new Map(after.map((p) => [p.permission, p]));
  const added = after.filter((p) => !beforeByType.has(p.permission)).map((p) => p.permission);
  const removed = before.filter((p) => !afterByType.has(p.permission)).map((p) => p.permission);
  const changed = after.filter((p) => {
    const old = beforeByType.get(p.permission);
    return old && permissionSignature(old) !== permissionSignature(p);
  }).map((p) => p.permission);
  return { added: [...new Set(added)], removed: [...new Set(removed)], changed: [...new Set(changed)] };
}

export class PluginRegistryStore {
  constructor(private readonly db: PluginDatabase, private readonly now: () => number = Date.now) {
    this.db.exec(SCHEMA);
  }

  /**
   * 将扫描结果合并进登记表。用户字段不会被扫描覆盖；项目配置指纹变化时，
   * 对应条目会被停用并要求重新信任/确认。返回合并后的完整记录。
   */
  upsertScanned(scan: PluginRecordView[]): PluginRecordView[] {
    const upsert = this.db.prepare(`
      INSERT INTO plugin_v2_records (
        id, manifest_id, fingerprint, manifest_json, source_json, project_path,
        enabled, priority, pinned_json, permissions_json, compatibility_json, diagnostics_json, status, installed_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, '[]', '[]', ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        manifest_id = excluded.manifest_id,
        fingerprint = excluded.fingerprint,
        manifest_json = excluded.manifest_json,
        source_json = excluded.source_json,
        project_path = excluded.project_path,
        compatibility_json = excluded.compatibility_json,
        diagnostics_json = excluded.diagnostics_json,
        updated_at = excluded.updated_at
    `);
    const disable = this.db.prepare("UPDATE plugin_v2_records SET enabled = 0, status = 'disabled' WHERE id = ?");
    const existing = this.db.prepare("SELECT fingerprint, project_path, enabled, manifest_json, permissions_json FROM plugin_v2_records WHERE id = ?");
    const apply = (record: PluginRecordView) => {
      const before = existing.get(record.id) as Pick<PluginRow, "fingerprint" | "project_path" | "enabled" | "manifest_json" | "permissions_json"> | undefined;
      const changed = Boolean(before && before.fingerprint !== record.fingerprint);
      let permissionDiff: PermissionDeclarationDiff | undefined;
      if (changed && before) {
        try {
          const oldManifest = JSON.parse(before.manifest_json) as PluginRecordView["manifest"];
          permissionDiff = diffPermissionDeclarations(oldManifest.permissions ?? [], record.manifest.permissions ?? []);
          if (permissionDiff.added.length || permissionDiff.changed.length || permissionDiff.removed.length) {
            record.diagnostics = [...record.diagnostics, {
              id: `permission-diff-${record.id}`.slice(0, 200),
              code: "PERMISSIONS_CHANGED",
              severity: "warning",
              message: `权限声明已变化：新增 ${permissionDiff.added.join(",") || "无"}；范围变化 ${permissionDiff.changed.join(",") || "无"}；移除 ${permissionDiff.removed.join(",") || "无"}。旧授权已清空，需重新确认。`,
              at: this.now()
            }];
          }
        } catch {
          // 旧 JSON 损坏时仍按指纹变化清空授权，不阻塞新清单登记。
        }
      }
      if (changed) this.retireSource(this.get(record.id)!, "version-changed");
      upsert.run(
        record.id,
        record.manifestId,
        record.fingerprint,
        JSON.stringify(record.manifest),
        JSON.stringify(record.source),
        record.projectPath ?? null,
        JSON.stringify(record.compatibility),
        JSON.stringify(record.diagnostics),
        record.status,
        record.installedAt ?? null,
        this.now()
      );
      if (changed) {
        // 即使原条目已停用，旧版本授权也不能在升级/配置变化后继续沿用。
        if (before?.enabled) disable.run(record.id);
        this.db.prepare("UPDATE plugin_v2_records SET permissions_json = '[]' WHERE id = ?").run(record.id);
        if (permissionDiff && (permissionDiff.added.length || permissionDiff.changed.length)) {
          this.audit({
            pluginId: record.id,
            projectPath: record.projectPath,
            action: "permission_changed",
            decision: "denied",
            summary: `清单权限变化，旧授权已失效：+${permissionDiff.added.join(",") || "无"} ~${permissionDiff.changed.join(",") || "无"}`
          });
        }
      }
    };
    if (this.db.transaction) this.db.transaction(() => scan.forEach(apply))();
    else scan.forEach(apply);
    return this.list();
  }

  /**
   * 全量扫描后删除“本次明确覆盖的来源范围内已消失”的推断条目。
   * 只按 sourceKey 前缀匹配配置文件/包目录，不按项目整目录删除，避免误删其他工具来源。
   */
  removeMissingFromScan(
    found: PluginRecordView[],
    previous: PluginRecordView[],
    scannedPaths: string[],
    diagnostics: Array<{ path?: string; severity: string }> = []
  ): number {
    const foundIds = new Set(found.map((record) => record.id));
    const foundSourceKeys = new Set(found.map((record) => record.source.sourceKey));
    const scanned = scannedPaths.map(canonicalPath);
    const candidates = previous.filter((record) => {
      if (foundIds.has(record.id) || foundSourceKeys.has(record.source.sourceKey)) return false;
      const oldManifest = record.source.manifestPath;
      if (!oldManifest) return false;
      const manifest = canonicalPath(oldManifest);
      // 该来源本次读取/解析失败时无法证明条目已删除，保留旧登记与运行时。
      const unreliable = diagnostics.some((diagnostic) => {
        if (!diagnostic.path || diagnostic.severity === "info") return false;
        const diagnosticPath = canonicalPath(diagnostic.path);
        return isSameOrAncestor(diagnosticPath, manifest);
      });
      if (unreliable) return false;
      return scanned.some((scanPath) => isSameOrAncestor(scanPath, manifest));
    });
    const removed = candidates;
    const stmt = this.db.prepare("DELETE FROM plugin_v2_records WHERE id = ?");
    const apply = (record: PluginRecordView) => {
      this.retireSource(record, "uninstalled");
      stmt.run(record.id);
      this.audit({
        pluginId: record.id,
        projectPath: record.projectPath,
        action: "uninstalled",
        summary: "扫描发现来源条目已删除或移除，注销登记（不删除用户文件）"
      });
    };
    if (this.db.transaction) this.db.transaction(() => removed.forEach(apply))();
    else removed.forEach(apply);
    return removed.length;
  }

  get(id: string): PluginRecordView | undefined {
    const row = this.db.prepare("SELECT * FROM plugin_v2_records WHERE id = ?").get(id) as PluginRow | undefined;
    return row ? this.hydrate(row) : undefined;
  }

  list(): PluginRecordView[] {
    const rows = this.db.prepare("SELECT * FROM plugin_v2_records ORDER BY manifest_id ASC, id ASC").all() as PluginRow[];
    return rows.map((row) => this.hydrate(row));
  }

  setEnabled(id: string, enabled: boolean): PluginRecordView {
    const current = this.get(id);
    if (!current) throw new Error(`插件未登记: ${id}`);
    if (enabled && current.projectPath && !this.isTrusted(current)) {
      throw new Error("项目或插件配置尚未受信任，请先确认工作区与配置变更");
    }
    if (enabled && (current.compatibility.status === "incompatible"
      || (current.manifest.kinds.includes("dsh-plugin") && current.compatibility.status === "partial"))) {
      throw new Error(`插件不兼容: ${current.compatibility.reason ?? current.compatibility.missingServices.join(", ")}`);
    }
    if (enabled) assertLaunchPermissions(current);
    this.db.prepare("UPDATE plugin_v2_records SET enabled = ?, status = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, enabled ? "enabled" : "disabled", this.now(), id);
    this.audit({
      pluginId: id,
      projectPath: current.projectPath,
      action: enabled ? "enabled" : "disabled",
      decision: "allowed",
      summary: enabled ? "启用插件" : "停用插件"
    });
    return this.get(id)!;
  }

  setPriority(id: string, priority: number): PluginRecordView {
    if (!Number.isInteger(priority) || Math.abs(priority) > 100_000) throw new Error("priority 必须是合理范围内的整数");
    const current = this.get(id);
    if (!current) throw new Error(`插件未登记: ${id}`);
    this.db.prepare("UPDATE plugin_v2_records SET priority = ?, updated_at = ? WHERE id = ?")
      .run(priority, this.now(), id);
    this.audit({ pluginId: id, projectPath: current.projectPath, action: "priority_changed", summary: `优先级设为 ${priority}` });
    return this.get(id)!;
  }

  setSkillPinned(id: string, skillName: string, pinned: boolean): PluginRecordView {
    const current = this.get(id);
    if (!current) throw new Error(`插件未登记: ${id}`);
    if (!current.manifest.kinds.includes("skill")) throw new Error("只有 Skill 可以固定到上下文");
    const set = new Set(current.pinnedSkills);
    if (pinned) set.add(skillName);
    else set.delete(skillName);
    this.db.prepare("UPDATE plugin_v2_records SET pinned_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify([...set].sort()), this.now(), id);
    this.audit({ pluginId: id, action: "skill_pinned", summary: `${pinned ? "固定" : "取消固定"} Skill ${skillName}` });
    return this.get(id)!;
  }

  private atomic<T>(write: () => T): T {
    return this.db.transaction ? this.db.transaction(write)() : write();
  }

  /** Re-evaluate live trust and the installed bytes at the same boundary that
   * persists grants. A revocation never depends on access to the package. */
  setPermissions(id: string, rawGrants: unknown): PluginRecordView {
    return this.atomic(() => {
      const current = this.get(id);
      if (!current) throw new Error(`插件未登记: ${id}`);
      const next = reviewedGrants(current, rawGrants, this.now());
      this.writeGrants(current, next, "review");
      const updated = this.get(id)!;
      return updated.enabled && missingLaunchPermissions(updated).length ? this.setEnabled(id, false) : updated;
    });
  }

  private writeGrants(current: PluginRecordView, next: PluginPermissionGrant[], cause: "review" | "project-revoked") {
    const { entries, extendsAccess } = grantTransition(current, next, cause);
    if (!entries.length) return;
    if (extendsAccess) assertDeploymentContent(current);
    this.db.prepare("UPDATE plugin_v2_records SET permissions_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(next), this.now(), current.id);
    for (const entry of entries) this.audit(entry);
  }

  /** An uninstalled or replaced source cannot inherit trust even if the same
   * path and byte-for-byte version are discovered again in the future. */
  private retireSource(record: PluginRecordView, cause: "version-changed" | "uninstalled") {
    if (record.projectPath) {
      this.db.prepare("DELETE FROM plugin_source_trust WHERE project_path = ? AND source_key = ?")
        .run(normalizeProjectPath(record.projectPath), record.source.sourceKey);
    }
    for (const entry of grantTransition(record, [], cause).entries) this.audit(entry);
  }

  readValue(id: string, project: string, key: string): string | null {
    const row = this.db.prepare("SELECT value FROM plugin_runtime_values WHERE plugin_id = ? AND project_path = ? AND key = ?")
      .get(id, project, key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  writeValue(id: string, project: string, key: string, value: string): void {
    if (Buffer.byteLength(value) > 16384) throw new Error("单条插件存储超过 16KB");
    const count = this.db.prepare("SELECT COUNT(*) AS n FROM plugin_runtime_values WHERE plugin_id = ? AND project_path = ?")
      .get(id, project) as { n: number };
    if (count.n >= 64 && this.readValue(id, project, key) === null) throw new Error("项目插件存储已满");
    this.db.prepare(`INSERT INTO plugin_runtime_values(plugin_id, project_path, key, value) VALUES (?, ?, ?, ?)
      ON CONFLICT(plugin_id, project_path, key) DO UPDATE SET value = excluded.value`).run(id, project, key, value);
  }

  remove(id: string): void {
    this.atomic(() => {
      const current = this.get(id);
      if (!current) return;
      this.retireSource(current, "uninstalled");
      this.db.prepare("DELETE FROM plugin_v2_records WHERE id = ?").run(id);
      this.audit({ pluginId: id, projectPath: current.projectPath, action: "uninstalled", summary: "删除插件登记" });
    });
  }

  private revokeProject(normalized: string) {
    this.db.prepare("DELETE FROM plugin_source_trust WHERE project_path = ?").run(normalized);
    // Registered paths may contain Windows separators or a trailing slash.
    const rows = this.db.prepare("SELECT * FROM plugin_v2_records WHERE project_path IS NOT NULL").all() as PluginRow[];
    const disable = this.db.prepare("UPDATE plugin_v2_records SET enabled = 0, status = 'disabled', updated_at = ? WHERE id = ?");
    for (const row of rows) {
      if (!row.project_path || normalizeProjectPath(row.project_path) !== normalized) continue;
      const current = this.hydrate(row);
      this.writeGrants(current, current.permissions.filter(grant => grant.decision === "deny"), "project-revoked");
      disable.run(this.now(), row.id);
      if (row.enabled) this.audit({ pluginId: row.id, projectPath: normalized, action: "disabled",
        decision: "recorded", summary: "工作区撤销信任，已停用插件" });
    }
  }

  setWorkspaceTrusted(projectPath: string, trusted: boolean): WorkspaceTrustRecord {
    return this.atomic(() => {
      const normalized = normalizeProjectPath(projectPath);
      const before = this.getWorkspaceTrust(normalized);
      if (trusted && before?.trusted) return before;
      // Also invalidate grants left behind by an older version's revoked row.
      if (!trusted || before?.trusted === false) this.revokeProject(normalized);
      const now = this.now();
      this.db.prepare(`
        INSERT INTO plugin_workspace_trust(project_path, trusted, trusted_at, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(project_path) DO UPDATE SET
          trusted = excluded.trusted, trusted_at = excluded.trusted_at, updated_at = excluded.updated_at
      `).run(normalized, trusted ? 1 : 0, trusted ? now : null, now);
      this.audit({ projectPath: normalized, action: "trust_changed", decision: trusted ? "allowed" : "denied",
        summary: trusted ? "信任工作区" : "撤销工作区信任" });
      return this.getWorkspaceTrust(normalized)!;
    });
  }

  getWorkspaceTrust(projectPath: string): WorkspaceTrustRecord | undefined {
    const row = this.db.prepare("SELECT * FROM plugin_workspace_trust WHERE project_path = ?")
      .get(normalizeProjectPath(projectPath)) as WorkspaceRow | undefined;
    if (!row) return undefined;
    return {
      projectPath: row.project_path,
      trusted: row.trusted !== 0,
      trustedAt: row.trusted_at ?? undefined,
      updatedAt: row.updated_at
    };
  }

  /** 对当前扫描到的来源逐项确认指纹；之后只有指纹一致的来源自动受信。 */
  trustSources(projectPath: string, sources: Array<Pick<PluginSourceRef, "sourceKey"> & { fingerprint: string }>): void {
    const normalized = normalizeProjectPath(projectPath);
    const now = this.now();
    const stmt = this.db.prepare(`
      INSERT INTO plugin_source_trust(project_path, source_key, fingerprint, trusted, updated_at)
      VALUES (?, ?, ?, 1, ?)
      ON CONFLICT(project_path, source_key) DO UPDATE SET
        fingerprint = excluded.fingerprint, trusted = 1, updated_at = excluded.updated_at
    `);
    this.atomic(() => {
      this.setWorkspaceTrusted(normalized, true);
      for (const source of sources) stmt.run(normalized, source.sourceKey, source.fingerprint, now);
    });
  }

  isTrusted(record: Pick<PluginRecordView, "projectPath" | "source" | "fingerprint">): boolean {
    if (!record.projectPath) return true;
    const workspace = this.getWorkspaceTrust(record.projectPath);
    if (!workspace?.trusted) return false;
    const row = this.db.prepare(`
      SELECT fingerprint, trusted FROM plugin_source_trust
      WHERE project_path = ? AND source_key = ?
    `).get(normalizeProjectPath(record.projectPath), record.source.sourceKey) as SourceTrustRow | undefined;
    // 兼容“仅信任整个工作区”的显式旧调用：没有来源记录时不信任具体代码/配置。
    return Boolean(row?.trusted && row.fingerprint === record.fingerprint);
  }

  audit(input: AuditInput): void {
    this.db.prepare(`
      INSERT INTO plugin_audit_log(at, plugin_id, project_path, action, decision, permission, summary, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      this.now(),
      input.pluginId ?? null,
      input.projectPath ?? null,
      input.action,
      input.decision ?? "recorded",
      input.permission ?? null,
      input.summary.slice(0, 2000),
      JSON.stringify(input.metadata ?? {})
    );
  }

  listAudit(limit = 100, pluginId?: string): PluginAuditEntry[] {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = (pluginId
      ? this.db.prepare("SELECT * FROM plugin_audit_log WHERE plugin_id = ? ORDER BY id DESC LIMIT ?").all(pluginId, safeLimit)
      : this.db.prepare("SELECT * FROM plugin_audit_log ORDER BY id DESC LIMIT ?").all(safeLimit)) as Array<{
        id: number; at: number; plugin_id: string | null; project_path: string | null;
        action: PluginAuditAction; decision: PluginAuditEntry["decision"];
        permission: PluginAuditEntry["permission"] | null; summary: string; metadata_json: string;
      }>;
    return rows.map((row) => ({
      id: row.id,
      at: row.at,
      pluginId: row.plugin_id ?? undefined,
      projectPath: row.project_path ?? undefined,
      action: row.action,
      decision: row.decision,
      permission: row.permission ?? undefined,
      summary: row.summary,
      metadata: parseJson<Record<string, unknown>>(row.metadata_json, {})
    }));
  }

  private hydrate(row: PluginRow): PluginRecordView {
    const manifest = parseJson<PluginRecordView["manifest"]>(row.manifest_json, {} as PluginRecordView["manifest"]);
    const source = parseJson<PluginSourceRef>(row.source_json, { kind: "explicit-path", sourceKey: row.id });
    const projectPath = row.project_path ?? undefined;
    const trusted = this.isTrusted({ projectPath, source, fingerprint: row.fingerprint });
    const enabled = row.enabled !== 0 && trusted;
    return {
      id: row.id,
      manifestId: row.manifest_id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description ?? "",
      kinds: manifest.kinds,
      provides: manifest.provides ?? [],
      runtime: manifest.runtime ?? "declarative",
      source,
      status: !trusted && projectPath ? "discovered" : enabled ? "enabled" : (row.status as PluginRecordView["status"]),
      enabled,
      trusted,
      projectPath,
      priority: row.priority,
      pinnedSkills: parseJson<string[]>(row.pinned_json, []),
      fingerprint: row.fingerprint,
      manifest,
      compatibility: parseJson<PluginRecordView["compatibility"]>(row.compatibility_json, {
        status: "not-checked", supportedServices: [], missingServices: [], unsupportedApis: []
      }),
      permissions: parseJson<PluginPermissionGrant[]>(row.permissions_json, []),
      diagnostics: parseJson<PluginRecordView["diagnostics"]>(row.diagnostics_json, []),
      installedAt: row.installed_at ?? undefined,
      updatedAt: row.updated_at
    };
  }
}

export function newAuditId(): string {
  return randomUUID();
}
