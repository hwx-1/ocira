import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CloudHistoryChange,
  CloudMessageSyncInput,
  CloudSyncBatchRequest,
  CloudSyncBatchResult,
  CloudSyncStatus,
  CloudTaskApprovalSyncInput,
  CloudTaskEventSyncInput,
  CloudTaskFollowUpSyncInput,
  CloudTaskRoundSyncInput,
  CloudTaskSyncInput
} from "@myagent/protocol-sdk";
import { validateHistoryOwnership } from "./history-ownership.js";
import { readChanges, reconcileLegacy } from "../db/history-journal.js";
import { daemonDb, type TaskRow } from "../db/sqlite.js";
import { CloudRelay, type CloudAuthority } from "./cloud-relay.js";
import { cloudSession, type CloudSessionStatus } from "./cloud-session.js";
import { daemonConfig } from "../config.js";
import { restrictPrivatePath } from "./private-files.js";

/**
 * 云端历史上行管理器。
 *
 * 状态文件只保存 installationId、账号级游标和 tombstone，不保存 accessToken、
 * 消息正文或模型配置。所有 HTTP 都在后台执行；本地 SQLite 是唯一权威数据源。
 */

const SYNC_INTERVAL_MS = 15_000;
const HTTP_TIMEOUT_MS = 45_000;
const CONVERSATION_BATCH_SIZE = 10;
const MESSAGE_BATCH_SIZE = 500;
const EVENT_BATCH_SIZE = 1_000;
const ROUND_BATCH_SIZE = 20;
const APPROVAL_BATCH_SIZE = 100;
const MAX_ERROR_LENGTH = 300;
const MAX_JSON_LENGTH = 24_000;
const MAX_JSON_BYTES = 20_000;
/** 小于当前中继通用 64KB body 上限；为 JSON 键名和 UTF-8 留出余量。 */
const MAX_REQUEST_BYTES = 48_000;
const MAX_TEXT_BYTES = 32_000;
/** 云端附件接口上限；超限文件直接跳过，避免反复失败重试。 */
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
/** 单批最多上传 4 张图片，避免一次同步耗时过长。 */
const ATTACHMENT_UPLOAD_LIMIT = 4;
/** 附件缓存条目上限，超出后按上传时间淘汰最旧条目。 */
const ATTACHMENT_CACHE_LIMIT = 20_000;
/** 补传附件时每轮最多重新取多少条历史消息。 */
const MAX_ATTACHMENT_RESEND_MESSAGES = 50;

type OwnershipKind = "conversations" | "tasks";
type CursorMap<T> = Record<string, T>;

interface ConversationCursor {
  updatedAt: number;
  archivedAt: number | null;
  metaSignature: string;
  messageMaxId: number;
}

interface TaskCursor {
  updatedAt: number;
  status: string;
  round: number;
  /** 全部任务上行白名单字段的哈希，弥补毫秒时间戳与标题/认领等非状态变化。 */
  signature: string;
  eventSeq: number;
  roundsMax: number;
}

interface DeleteTombstone {
  deletedAt: number;
  /** 已收到服务端批次确认；记录本身永久保留，防止同 ID 被全量扫描重新上传。 */
  ackedAt: number | null;
}

/** 已上传附件的本地缓存：localId → 云端附件 id，命中后不再重复上传。 */
interface AttachmentCacheEntry {
  attachmentId: string;
  uploadedAt: number;
}

/** 尚未上传成功的附件；下一轮会重新取出所属消息补传。 */
interface PendingAttachmentEntry {
  sessionId: string;
  messageId: number;
}

interface AccountSyncState {
  relay?: string;
  historyRevision: number;
  reconcileLegacy: boolean;
  conversations: CursorMap<ConversationCursor>;
  tasks: CursorMap<TaskCursor>;
  followUps: Record<string, string>;
  approvals: Record<string, string>;
  tombstones: {
    conversations: Record<string, DeleteTombstone>;
    tasks: Record<string, DeleteTombstone>;
  };
  attachments: Record<string, AttachmentCacheEntry>;
  pendingAttachments: Record<string, PendingAttachmentEntry>;
  lastSuccessAt: number | null;
  lastError: string | null;
  failures: number;
  nextRetryAt: number;
  retryDelayMs: number;
  /** 可认领无主记录的最早时间。重启和同账号恢复不得扩大历史范围。 */
  activatedAt: number;
  lastActiveAt: number;
  lastDeactivatedAt: number | null;
}

interface HistorySyncState {
  version: 1;
  installationId: string;
  owners: {
    conversations: Record<string, string>;
    tasks: Record<string, string>;
  };
  accounts: Record<string, AccountSyncState>;
  lastUserId: string | null;
  lastDeactivatedUserId: string | null;
}

interface ConversationRow {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
}

interface MessageRow {
  id: number;
  role: string;
  content: string;
  images: string | null;
  createdAt: number;
  modelId?: string | null;
}

interface FollowUpRow {
  id: number;
  task_id: string;
  prompt: string;
  expert_id: string | null;
  attachment_ids: string;
  model_choice: string | null;
  created_at: number;
}

interface ApprovalRow {
  id: string;
  task_id: string;
  action_type: string;
  summary: string;
  payload: string;
  status: string;
  resolved_by: string | null;
  created_at: number;
  resolved_at: number | null;
}

interface HistorySyncOptions {
  homeDir?: string;
  db?: typeof daemonDb;
  cloud?: CloudAuthority;
  autoStart?: boolean;
}

// Task events and approvals have extensible payloads. Keep engine-only
// context, sources and usage out of the history channel, even when nested.
// User messages and answers follow their existing history policy separately.
const LOCAL_CONTEXT_KEY = /^(?:contextSources|memory(?:Context|Sources?|Usage|Policy|Manifest|Candidates?|Records?|Snapshot|Blocks?|Embeddings?|Evidence|Provenance|Recall|Injection))$/i;
const SECRET_KEY = /(api[_-]?key|token|secret|password|authorization|credential)/i;
const IMAGE_DATA_URL = /data:image\/[a-z0-9.+-]+(?:;[a-z0-9=._-]+)*,[^\s"']+/gi;
/** 只认白名单图片类型；其它 dataURL（文本/PDF/SVG 等）一律不上传。 */
const ATTACHMENT_DATA_URL = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/;
const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif"
};
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

interface ParsedAttachmentImage {
  mimeType: string;
  base64: string;
  size: number;
  name: string;
}

/** 本批排队中的附件上传任务；成功后把结果写回所属消息。 */
interface AttachmentUploadTask {
  localId: string;
  sessionId: string;
  messageId: number;
  image: ParsedAttachmentImage;
  target: CloudMessageSyncInput;
}

/** 按真实文件头判定图片类型；无法识别返回 null，避免把任意 base64 当图片上传。 */
function sniffImageMime(head: Buffer): string | null {
  if (head.length >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((byte, index) => head[index] === byte)) {
    return "image/png";
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 4 && head.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (head.length >= 12 && head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") {
    return "image/webp";
  }
  return null;
}

function parseAttachmentImage(value: unknown, index: number): ParsedAttachmentImage | null {
  if (typeof value !== "string") return null;
  const match = ATTACHMENT_DATA_URL.exec(value.trim());
  if (!match) return null;
  const base64 = match[2];
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const size = Math.floor((base64.length * 3) / 4) - padding;
  if (size <= 0) return null;
  // 只解码前缀用于文件头校验，避免为大图分配完整 Buffer。
  const mimeType = sniffImageMime(Buffer.from(base64.slice(0, 32), "base64"));
  if (!mimeType) return null;
  return { mimeType, base64, size, name: `image-${index + 1}.${IMAGE_EXTENSIONS[mimeType] ?? "bin"}` };
}

function emptyAccount(): AccountSyncState {
  return {
    conversations: {},
    tasks: {},
    historyRevision: 0,
    reconcileLegacy: false,
    followUps: {},
    approvals: {},
    tombstones: { conversations: {}, tasks: {} },
    attachments: {},
    pendingAttachments: {},
    lastSuccessAt: null,
    lastError: null,
    failures: 0,
    nextRetryAt: 0,
    retryDelayMs: 5_000,
    activatedAt: 0,
    lastActiveAt: 0,
    lastDeactivatedAt: null
  };
}

function emptyState(installationId: string): HistorySyncState {
  return {
    version: 1,
    installationId,
    owners: { conversations: {}, tasks: {} },
    accounts: {},
    lastUserId: null,
    lastDeactivatedUserId: null
  };
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseJsonArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function utf8Prefix(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  return `${Buffer.from(value, "utf8").subarray(0, Math.max(0, maxBytes - 3)).toString("utf8")}…`;
}

function cleanText(value: unknown, maxLength = 20_000): string {
  if (typeof value !== "string") return "";
  return value.replace(IMAGE_DATA_URL, "[image omitted]").slice(0, maxLength);
}

function safeText(value: unknown, maxLength = 20_000): string {
  return utf8Prefix(cleanText(value, maxLength), MAX_TEXT_BYTES);
}

function requestBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** 递归移除秘密字段、图片 dataURL，并限制深度/数组/字符串，避免大事件撑爆请求。 */
export function sanitizeHistoryJson(value: unknown, depth = 0): unknown {
  if (depth > 10) return "[truncated]";
  if (typeof value === "string") return safeText(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeHistoryJson(item, depth + 1));
  }
  if (typeof value !== "object") return undefined;
  // Preserve the sequence of old events while removing local-only payloads.
  const type = (value as Record<string, unknown>).type;
  if (typeof type === "string" && type.startsWith("memory.")) return { type: "event" };
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
    if (LOCAL_CONTEXT_KEY.test(key.replace(/[_-]/g, ""))) continue;
    if (SECRET_KEY.test(key)) {
      out[key] = "[redacted]";
      continue;
    }
    out[key] = sanitizeHistoryJson(child, depth + 1);
  }
  return out;
}

function limitedJson(value: unknown, maxLength = MAX_JSON_LENGTH): Record<string, unknown> {
  const sanitized = sanitizeHistoryJson(value);
  let encoded: string;
  try {
    encoded = JSON.stringify(sanitized);
  } catch {
    return { truncated: true, reason: "unserializable" };
  }
  if (encoded.length <= maxLength && Buffer.byteLength(encoded, "utf8") <= MAX_JSON_BYTES) {
    return sanitized as Record<string, unknown>;
  }
  const type = asObject(sanitized).type;
  return {
    type: typeof type === "string" ? type.slice(0, 80) : "event",
    truncated: true,
    reason: "payload_too_large"
  };
}

/**
 * task_rounds.execution 的显式白名单。
 * 已知结构见 TaskRoundExecution / TaskModelSelection；未知 modelSelection 字段一律不上传。
 */
export function sanitizeTaskRoundExecution(raw: unknown): Record<string, unknown> {
  const execution = asObject(raw);
  const out: Record<string, unknown> = {};
  if (typeof execution.prompt === "string") out.prompt = cleanText(execution.prompt, 100_000);
  if (typeof execution.expertId === "string") out.expertId = execution.expertId.slice(0, 160);
  if (Array.isArray(execution.attachmentIds)) {
    out.attachmentIds = safeStringArray(execution.attachmentIds);
  }

  const modelChoice = safeModelChoice(execution.modelChoice);
  if (modelChoice) out.modelChoice = modelChoice;

  const selection = asObject(execution.modelSelection);
  const safeSelection: Record<string, unknown> = {};
  for (const key of ["preferredModelId", "logicalModelId", "endpointId", "source"] as const) {
    if (typeof selection[key] === "string") safeSelection[key] = selection[key].slice(0, 256);
  }
  if (typeof selection.strict === "boolean") safeSelection.strict = selection.strict;
  if (Object.keys(safeSelection).length > 0) out.modelSelection = safeSelection;
  return out;
}

function safeStringArray(value: unknown, maxItems = 100): string[] {
  if (!Array.isArray(value)) return [];
  const items = value.filter((item): item is string => typeof item === "string").slice(0, maxItems);
  const out: string[] = [];
  let bytes = 0;
  for (const item of items) {
    const safe = item.slice(0, 1_000);
    bytes += Buffer.byteLength(safe, "utf8");
    if (bytes > 6_000) break;
    out.push(safe);
  }
  return out;
}

function safeModelChoice(value: unknown): Record<string, unknown> | undefined {
  const choice = asObject(value);
  if (choice.mode === "auto") return { mode: "auto" };
  if (choice.mode === "manual" && typeof choice.modelId === "string") {
    return { mode: "manual", modelId: choice.modelId.slice(0, 256) };
  }
  return undefined;
}

function hashSignature(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

function safeErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(IMAGE_DATA_URL, "[image omitted]")
    .slice(0, MAX_ERROR_LENGTH);
}

export class HistorySyncManager {
  private readonly stateFile: string;
  private ownershipIssue?: string;
  private writeDirectory?: string;
  private readonly db: typeof daemonDb;
  private readonly cloud: CloudAuthority;
  private state: HistorySyncState;
  private pass?: CloudRelay;
  private activeUserId: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private running = false;
  private queued = false;
  private queuedForce = false;
  private idleWaiters: Array<() => void> = [];
  /** 本轮附件相关错误；附件失败不算整体同步失败，但要保留在 lastError 便于排查。 */
  private attachmentError: string | null = null;

  constructor(options: HistorySyncOptions = {}) {
    const homeDir = options.homeDir ?? daemonConfig.homeDir;
    this.db = options.db ?? daemonDb;
    this.cloud = options.cloud ?? cloudSession;
    fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    this.stateFile = path.join(homeDir, "history-sync.json");
    this.state = this.loadState();
    if (options.autoStart !== false) this.start();
  }

  private loadState(): HistorySyncState {
    let parsed: Record<string, unknown>;
    try {
      const file = fs.lstatSync(this.stateFile, { throwIfNoEntry: false });
      if (!file) {
        const state = emptyState(`inst_${randomUUID()}`);
        if (!this.saveState(state)) this.ownershipIssue = "无法保存本机历史归属，已暂停同步，请检查存储后重启";
        return state;
      }
      if (!file.isFile()) throw new Error("invalid history file");
      parsed = validateHistoryOwnership(JSON.parse(fs.readFileSync(this.stateFile, "utf8")));
    } catch {
      this.ownershipIssue = "无法核实本机历史归属，已保留原文件并暂停同步，请检查 history-sync.json 后重启";
      console.error(`[HistorySync] ${this.ownershipIssue}`);
      return emptyState("");
    }
    const state = emptyState(parsed.installationId as string);
    const owners = asObject(parsed.owners);
    state.owners.conversations = { ...asObject(owners.conversations) } as Record<string, string>;
    state.owners.tasks = { ...asObject(owners.tasks) } as Record<string, string>;
    const accounts = asObject(parsed.accounts);
    for (const [userId, rawAccount] of Object.entries(accounts)) {
      const raw = asObject(rawAccount);
      const account = emptyAccount();
      if (typeof raw.relay === "string") account.relay = raw.relay;
      account.historyRevision = Number.isSafeInteger(raw.historyRevision) ? Number(raw.historyRevision) : 0;
      account.reconcileLegacy = raw.historyRevision == null || raw.reconcileLegacy === true;
      account.conversations = { ...asObject(raw.conversations) } as CursorMap<ConversationCursor>;
      account.tasks = { ...asObject(raw.tasks) } as CursorMap<TaskCursor>;
      account.followUps = { ...asObject(raw.followUps) } as Record<string, string>;
      account.approvals = { ...asObject(raw.approvals) } as Record<string, string>;
      // 旧状态文件没有附件字段，缺失时按空对象处理（向后兼容）。
      for (const [localId, rawEntry] of Object.entries(asObject(raw.attachments))) {
        const entry = asObject(rawEntry);
        if (typeof entry.attachmentId === "string" && entry.attachmentId) {
          account.attachments[localId] = {
            attachmentId: entry.attachmentId,
            uploadedAt: typeof entry.uploadedAt === "number" ? entry.uploadedAt : 0
          };
        }
      }
      for (const [localId, rawEntry] of Object.entries(asObject(raw.pendingAttachments))) {
        const entry = asObject(rawEntry);
        if (typeof entry.sessionId === "string" && typeof entry.messageId === "number") {
          account.pendingAttachments[localId] = { sessionId: entry.sessionId, messageId: entry.messageId };
        }
      }
      const tombstones = asObject(raw.tombstones);
      account.tombstones.conversations = {
        ...asObject(tombstones.conversations)
      } as Record<string, DeleteTombstone>;
      account.tombstones.tasks = { ...asObject(tombstones.tasks) } as Record<string, DeleteTombstone>;
      if (typeof raw.lastSuccessAt === "number") account.lastSuccessAt = raw.lastSuccessAt;
      if (typeof raw.lastError === "string") account.lastError = raw.lastError.slice(0, MAX_ERROR_LENGTH);
      if (typeof raw.failures === "number") account.failures = raw.failures;
      if (typeof raw.nextRetryAt === "number") account.nextRetryAt = raw.nextRetryAt;
      if (typeof raw.retryDelayMs === "number") account.retryDelayMs = raw.retryDelayMs;
      if (typeof raw.activatedAt === "number") account.activatedAt = raw.activatedAt;
      if (typeof raw.lastActiveAt === "number") account.lastActiveAt = raw.lastActiveAt;
      if (typeof raw.lastDeactivatedAt === "number") account.lastDeactivatedAt = raw.lastDeactivatedAt;
      state.accounts[userId] = account;
    }
    state.lastUserId = typeof parsed.lastUserId === "string" ? parsed.lastUserId : null;
    state.lastDeactivatedUserId =
      typeof parsed.lastDeactivatedUserId === "string" ? parsed.lastDeactivatedUserId : null;
    return state;
  }

  private stateWriteDirectory(): string {
    const home = path.dirname(this.stateFile);
    if (process.platform !== "win32") return home;
    // Set the ACL once, before writing any data. Same-volume renames preserve the file's ACL.
    // This keeps synchronous subprocesses off the frequent history sync path.
    const folder = path.join(home, ".history-sync-tmp");
    if (!this.writeDirectory || !fs.existsSync(folder)) {
      fs.mkdirSync(folder, { recursive: true });
      restrictPrivatePath(folder);
      this.writeDirectory = folder;
    }
    if (!fs.lstatSync(folder).isDirectory()) throw new Error("历史同步暂存目录异常");
    return folder;
  }

  private saveState(state = this.state): boolean {
    if (this.ownershipIssue) return false;
    let temporary: string | undefined;
    try {
      temporary = path.join(this.stateWriteDirectory(), randomUUID() + ".tmp");
      fs.writeFileSync(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, this.stateFile);
      return true;
    } catch (err) {
      console.error(`[HistorySync] 状态落盘失败: ${safeErrorMessage(err)}`);
      try {
        if (temporary) fs.rmSync(temporary, { force: true });
      } catch {
        // ignore
      }
      return false;
    }
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    this.timer = setInterval(() => this.poke(), SYNC_INTERVAL_MS);
    this.timer.unref?.();
    this.syncNow();
  }

  /** Legacy Bot rows have no account column. Shared installations must not
   * silently upload every old identity to whichever user signs in next. */
  public canBindLegacyBots(userId: string, savedSession: boolean): boolean {
    if (this.ownershipIssue) return false;
    const ids = Object.keys(this.state.accounts);
    return ids.length === 0 ? savedSession : ids.length === 1 && ids[0] === userId;
  }

  /** 本地业务变化后的非阻塞提示；正在同步时合并为一次后续扫描。 */
  public poke(): void {
    const status = this.cloud.status();
    try {
      if (!this.reconcileAccount(status)) return;
    } catch (err) {
      console.error(`[HistorySync] 账号切换处理失败: ${safeErrorMessage(err)}`);
      return;
    }
    this.queued = true;
    void this.drain(false);
  }

  /** RPC history.syncNow：只调度后台任务，不等待网络。 */
  public syncNow(): { accepted: boolean; status: CloudSyncStatus } {
    const status = this.cloud.status();
    const accepted = Boolean(status.linked && status.userId && this.matchesRelay(status.userId));
    if (accepted) {
      this.queuedForce = true;
      this.poke();
    }
    return { accepted, status: this.getStatus() };
  }

  /** 供定向测试等待一次完整排空；正常 RPC 不调用。 */
  public async syncNowAndWait(): Promise<CloudSyncStatus> {
    const status = this.cloud.status();
    if (status.linked && status.userId) {
      this.reconcileAccount(status);
      this.queued = true;
      this.queuedForce = true;
      if (this.running) {
        await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
      } else {
        await this.drain(true);
      }
    }
    return this.getStatus();
  }

  /** Read-only ownership check: do not claim or sync a session on an agent RPC. */
  public canUseConversation(id: string, createdAt: number): boolean {
    if (this.ownershipIssue) return false;
    const owner = this.state.owners.conversations[id];
    const { userId } = this.cloud.status();
    if (userId && !this.matchesRelay(userId)) return false;
    if (owner) return owner === userId;
    if (!userId) return true;
    const account = this.state.accounts[userId];
    return !!account && this.canClaim(createdAt, account);
  }

  /** Reading a task for memory review must not claim it for the active account. */
  public canUseTask(id: string, createdAt: number): boolean {
    if (this.ownershipIssue) return false;
    const owner = this.state.owners.tasks[id];
    const { userId } = this.cloud.status();
    if (userId && !this.matchesRelay(userId)) return false;
    if (owner) return owner === userId;
    if (!userId) return true;
    const account = this.state.accounts[userId];
    return !!account && this.canClaim(createdAt, account);
  }

  /** cloud.session 写入前调用：把已产生但尚未扫描的无主数据留给旧账号。 */
  public beforeCloudSessionChange(): void {
    const current = this.cloud.status();
    if (current.linked && current.userId && this.matchesRelay(current.userId) && this.activeUserId !== current.userId) {
      this.reconcileAccount(current);
    }
    if (!this.activeUserId) return;
    const account = this.state.accounts[this.activeUserId];
    if (!account) return;
    this.claimAllUnowned(this.activeUserId, account);
    this.saveState();
  }

  /** cloud.session 写入后调用：停止旧账号队列并立即调度新账号。 */
  public onCloudSessionChanged(): void {
    // Distinguish an explicit login from restoring an existing installation.
    // Never decide account ownership by whether some observer already created
    // an empty queue entry during the transition.
    const status = this.cloud.status();
    if (status.linked && status.userId && this.matchesRelay(status.userId)) {
      this.reconcileAccount(status, true);
      const account = this.ensureAccount(status.userId);
      account.nextRetryAt = 0;
      this.saveState();
    }
    this.poke();
  }

  public recordConversationDelete(localId: string, createdAt?: number): void {
    this.recordDelete("conversations", localId, createdAt);
  }

  /** 预留任务删除入口；当前 daemon 没有任务删除 RPC。 */
  public recordTaskDelete(localId: string, createdAt?: number): void {
    this.recordDelete("tasks", localId, createdAt);
  }

  private recordDelete(kind: OwnershipKind, localId: string, createdAt?: number): void {
    if (!localId) return;
    let owner: string | null = this.state.owners[kind][localId] ?? null;
    if (!owner && this.activeUserId) {
      const account = this.ensureAccount(this.activeUserId);
      if (createdAt === undefined || this.canClaim(createdAt, account)) owner = this.activeUserId;
    } else if (!owner) {
      // 仅在退出/未激活时使用最近账号；活跃新账号不能接管早于其激活时间的旧行删除。
      owner = this.state.lastDeactivatedUserId ?? this.state.lastUserId;
    }
    if (!owner || !this.state.accounts[owner]) return;
    this.state.owners[kind][localId] = owner;
    const account = this.state.accounts[owner];
    account.tombstones[kind][localId] = { deletedAt: Date.now(), ackedAt: null };
    this.saveState();
    this.poke();
  }

  private ensureAccount(userId: string): AccountSyncState {
    let account = this.state.accounts[userId];
    if (!account) {
      account = emptyAccount();
      this.state.accounts[userId] = account;
    }
    return account;
  }

  private matchesRelay(userId: string): boolean {
    if (this.ownershipIssue) return false;
    const origin = this.state.accounts[userId]?.relay;
    return !origin || origin === this.cloud.status().cloudUrl;
  }

  private reconcileAccount(status: CloudSessionStatus, explicitLogin = false): string | null {
    if (this.ownershipIssue) return null;
    const userId = status.linked ? status.userId : undefined;
    if (!userId) {
      if (this.activeUserId) this.deactivateAccount(this.activeUserId);
      return null;
    }
    if (this.activeUserId && this.activeUserId !== userId) {
      this.deactivateAccount(this.activeUserId);
    } else if (!this.activeUserId && this.state.lastUserId && this.state.lastUserId !== userId) {
      // 上次进程可能在后台扫描前退出：新账号尚未产生任何数据，先把无主历史归给上次账号。
      const previous = this.state.accounts[this.state.lastUserId];
      if (previous) this.claimAllUnowned(this.state.lastUserId, previous);
    }
    if (!this.matchesRelay(userId)) throw new Error("该账号的历史属于另一云中继，已拒绝跨中继同步");
    if (this.activeUserId === userId) return userId;

    const firstAccount = Object.keys(this.state.accounts).length === 0;
    const account = this.ensureAccount(userId);
    account.relay = status.cloudUrl;
    const wasLatestUser = this.state.lastUserId === userId;
    const resumesAfterLogout = this.state.lastDeactivatedUserId === userId;
    // Only an already-authenticated legacy installation can adopt existing
    // rows on its first migration. An explicit new login cannot acquire local
    // data that predates it. Persist this lower bound across logout/restart.
    if (!wasLatestUser && !resumesAfterLogout) {
      account.activatedAt = firstAccount && !explicitLogin ? 0 : Date.now();
    }
    account.lastActiveAt = Date.now();
    this.state.lastUserId = userId;
    this.state.lastDeactivatedUserId = null;
    this.activeUserId = userId;
    this.saveState();
    return userId;
  }

  private deactivateAccount(userId: string): void {
    const account = this.state.accounts[userId];
    if (account) {
      this.claimAllUnowned(userId, account);
      const now = Date.now();
      account.lastActiveAt = now;
      account.lastDeactivatedAt = now;
    }
    this.state.lastDeactivatedUserId = userId;
    this.activeUserId = null;
    this.saveState();
  }

  private canClaim(createdAt: number, account: AccountSyncState): boolean {
    return Number.isFinite(createdAt) && createdAt >= account.activatedAt;
  }

  private claimAllUnowned(userId: string, account: AccountSyncState): void {
    const conversations = this.db.db.prepare("SELECT id, created_at AS createdAt FROM chat_sessions WHERE group_id IS NULL").all() as Array<{
      id: string;
      createdAt: number;
    }>;
    for (const row of conversations) {
      if (!this.state.owners.conversations[row.id] && this.canClaim(row.createdAt, account)) {
        this.state.owners.conversations[row.id] = userId;
      }
    }
    const tasks = this.db.db.prepare("SELECT id, created_at AS createdAt FROM tasks").all() as Array<{
      id: string;
      createdAt: number;
    }>;
    for (const row of tasks) {
      if (!this.state.owners.tasks[row.id] && this.canClaim(row.createdAt, account)) {
        this.state.owners.tasks[row.id] = userId;
      }
    }
  }

  private owns(kind: OwnershipKind, id: string, createdAt: number, account: AccountSyncState, userId: string, claim = true): boolean {
    if (account.tombstones[kind][id]) return false;
    const existing = this.state.owners[kind][id];
    if (existing) return existing === userId;
    if (!this.canClaim(createdAt, account)) return false;
    if (claim) this.state.owners[kind][id] = userId;
    return true;
  }

  private async drain(force: boolean): Promise<void> {
    if (this.running) {
      this.queued = true;
      this.queuedForce ||= force;
      return;
    }
    this.running = true;
    let first = true;
    try {
      while (this.queued || first) {
        const runForce = this.queuedForce || (first && force);
        this.queued = false;
        this.queuedForce = false;
        first = false;
        const outcome = await this.syncOnce(runForce);
        if (outcome !== "success" && !this.queuedForce) break;
      }
    } finally {
      this.running = false;
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
      // 扫描期间又有变化时，安排下一轮；失败则由持久化退避和 15s 定时器重试。
      if (this.queued) {
        const status = this.cloud.status();
        if (status.linked && status.userId) setTimeout(() => this.poke(), 0).unref?.();
      }
    }
  }

  private async syncOnce(force: boolean): Promise<"success" | "failure" | "backoff" | "unlinked"> {
    const status = this.cloud.status();
    const userId = status.linked ? status.userId : undefined;
    if (!status.linked || !userId) {
      if (this.activeUserId) this.deactivateAccount(this.activeUserId);
      return "unlinked";
    }
    if (!this.matchesRelay(userId)) return "unlinked";
    if (this.activeUserId !== userId) {
      const reconciled = this.reconcileAccount(status);
      if (!reconciled) return "unlinked";
    }
    const account = this.ensureAccount(userId);
    if (!force && Date.now() < account.nextRetryAt) return "backoff";

    try {
      this.pass = new CloudRelay(this.cloud);
      this.attachmentError = null;
      await this.syncConversationDeletes(userId, account);
      this.assertSameAccount(userId);
      await this.syncTaskDeletes(userId, account);
      this.assertSameAccount(userId);

      if (account.reconcileLegacy) {
        reconcileLegacy(this.db.db, JSON.stringify([this.state.installationId, userId]), account);
        account.reconcileLegacy = false;
      }
      // A recall can commit while an upload is in flight. Drain until a full
      // append pass has observed no new cuts, including after its last await.
      do {
        while (await this.syncChanges(userId, account)) this.assertSameAccount(userId);
        while (await this.syncConversationBatch(userId, account)) this.assertSameAccount(userId);
        while (await this.syncOneTaskBatch(userId, account)) this.assertSameAccount(userId);
      } while (this.pendingChanges(userId, account).length);

      this.assertSameAccount(userId);
      account.lastSuccessAt = Date.now();
      // 正文同步成功；附件失败只保留错误，不进入退避重试。
      account.lastError = this.attachmentError;
      account.failures = 0;
      account.retryDelayMs = 5_000;
      account.nextRetryAt = 0;
      this.saveState();
      return "success";
    } catch (err) {
      if (!this.pass?.current() || this.cloud.status().userId !== userId) {
        // 账号切换/退出导致的中断不是旧账号的网络故障；已确认游标此前已落盘。
        this.saveState();
        return "unlinked";
      }
      const message = safeErrorMessage(err);
      account.failures += 1;
      account.lastError = message;
      account.retryDelayMs = Math.min(300_000, Math.max(5_000, account.retryDelayMs * 2));
      account.nextRetryAt = Date.now() + account.retryDelayMs;
      this.saveState();
      console.warn(`[HistorySync] 同步失败（${account.failures}）: ${message}`);
      return "failure";
    } finally {
      this.pass = undefined;
    }
  }

  private assertSameAccount(userId: string): CloudRelay {
    if (!this.pass?.current() || this.pass.owner.userId !== userId || !this.matchesRelay(userId)) {
      throw new Error("cloud account changed");
    }
    return this.pass;
  }

  private async sendBatch(userId: string, batch: CloudSyncBatchRequest): Promise<CloudSyncBatchResult> {
    const relay = this.assertSameAccount(userId);
    batch.historyRevision ??= this.ensureAccount(userId).historyRevision;
    const response = await relay.request("/v1/history/sync", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    }, true);
    if (response.status === 401 || response.status === 403) {
      throw new Error(`云端拒绝历史同步（HTTP ${response.status}），保留本地数据并等待会话恢复`);
    }
    if (response.status === 429 || response.status >= 500) {
      throw new Error(`云端历史同步暂时不可用（HTTP ${response.status}）`);
    }
    if (!response.ok) throw new Error(`云端历史同步失败（HTTP ${response.status}）`);
    const result = (await relay.json(response)) as CloudSyncBatchResult;
    this.assertSameAccount(userId);
    if (result?.accepted !== true) throw new Error("云端历史同步响应未被接受");
    if ((result.historyRevision ?? 0) !== batch.historyRevision) {
      throw new Error("云端未确认历史修订，请检查中继版本后重试");
    }
    return result;
  }

  private pendingChanges(userId: string, account: AccountSyncState, claim = true): CloudHistoryChange[] {
    const db = this.db.db;
    return readChanges(db, account.historyRevision, change => {
      const chat = change.kind === "messages";
      const row = db.prepare(chat
        ? "SELECT created_at FROM chat_sessions WHERE id=? AND group_id IS NULL"
        : "SELECT created_at FROM tasks WHERE id=?").get(change.localId) as { created_at: number } | undefined;
      return !!row && this.owns(chat ? "conversations" : "tasks", change.localId, row.created_at, account, userId, claim);
    });
  }

  private async syncChanges(userId: string, account: AccountSyncState) {
    const changes = this.pendingChanges(userId, account);
    if (!changes.length) return false;
    const historyRevision = changes[changes.length - 1].seq;
    await this.sendBatch(userId, { ...this.baseBatch(), previousRevision: account.historyRevision,
      historyRevision, historyChanges: changes });
    for (const change of changes) {
      const id = change.localId;
      if (change.kind === "messages") {
        for (const [key, item] of Object.entries(account.pendingAttachments)) {
          if (item.sessionId === id && item.messageId >= change.fromId && item.messageId <= change.throughId &&
              !change.keep?.includes(item.messageId)) delete account.pendingAttachments[key];
        }
        const cursor = account.conversations[id];
        if (cursor) cursor.metaSignature = "refresh";
      } else if (change.kind === "followUp") {
        delete account.followUps[`${id}:${change.followUpId}`];
      } else {
        for (const approvalId of change.approvalIds ?? []) delete account.approvals[approvalId];
        const cursor = account.tasks[id];
        if (cursor) {
          cursor.signature = "refresh";
          cursor.roundsMax = Math.min(cursor.roundsMax, change.fromRound - 1);
          cursor.eventSeq = Math.min(cursor.eventSeq, Math.max(0, change.fromSeq - 1));
        }
      }
    }
    account.historyRevision = historyRevision;
    // Retain only unconfirmed changes. Never delete another account's interleaved rows.
    if (!this.saveState()) throw new Error("无法保存历史修订确认");
    this.db.db.prepare(`DELETE FROM history_changes WHERE seq IN (${changes.map(() => "?").join(",")})`)
      .run(...changes.map(change => change.seq));
    return true;
  }

  private baseBatch(): CloudSyncBatchRequest {
    return {
      installationId: this.state.installationId,
      deviceName: os.hostname().slice(0, 128),
      platform: process.platform
    };
  }

  private async syncConversationDeletes(userId: string, account: AccountSyncState): Promise<void> {
    const pending = Object.entries(account.tombstones.conversations)
      .filter(([, tombstone]) => !tombstone.ackedAt)
      .slice(0, 100);
    if (pending.length === 0) return;
    const batch = this.baseBatch();
    batch.conversationDeletes = pending.map(([localId, tombstone]) => ({ localId, deletedAt: tombstone.deletedAt }));
    await this.sendBatch(userId, batch);
    const now = Date.now();
    for (const [localId] of pending) account.tombstones.conversations[localId].ackedAt = now;
    this.saveState();
  }

  private async syncTaskDeletes(userId: string, account: AccountSyncState): Promise<void> {
    const pending = Object.entries(account.tombstones.tasks)
      .filter(([, tombstone]) => !tombstone.ackedAt)
      .slice(0, 100);
    if (pending.length === 0) return;
    const batch = this.baseBatch();
    batch.taskDeletes = pending.map(([localId, tombstone]) => ({ localId, deletedAt: tombstone.deletedAt }));
    await this.sendBatch(userId, batch);
    const now = Date.now();
    for (const [localId] of pending) account.tombstones.tasks[localId].ackedAt = now;
    this.saveState();
  }

  private getConversationCursor(account: AccountSyncState, id: string): ConversationCursor | undefined {
    const cursor = account.conversations[id];
    return cursor && typeof cursor === "object" ? cursor : undefined;
  }

  private async syncConversationBatch(userId: string, account: AccountSyncState): Promise<boolean> {
    const rows = this.db.db
      .prepare(
        "SELECT id, title, created_at AS createdAt, updated_at AS updatedAt, archived_at AS archivedAt FROM chat_sessions WHERE group_id IS NULL ORDER BY created_at ASC, id ASC"
      )
      .all() as ConversationRow[];
    const entries: Array<{
      row: ConversationRow;
      messages: CloudMessageSyncInput[];
      /** 本轮新扫描到的消息 id；游标只按它们推进，补传的历史消息不参与。 */
      newMessageIds: number[];
      /** 本地尾部消息被清理时允许游标回落，避免每轮误判有增量。 */
      maxMessageId: number;
    }> = [];
    /** 会话 → 消息 → 待上传附件 localId，用于下一轮补传。 */
    const pendingBySession = new Map<string, Map<number, string[]>>();
    for (const [localId, pending] of Object.entries(account.pendingAttachments)) {
      const byMessage = pendingBySession.get(pending.sessionId) ?? new Map<number, string[]>();
      const list = byMessage.get(pending.messageId) ?? [];
      list.push(localId);
      byMessage.set(pending.messageId, list);
      pendingBySession.set(pending.sessionId, byMessage);
    }
    const uploads: AttachmentUploadTask[] = [];
    let messageCount = 0;
    let uploadFailed = false;
    let attachmentError: string | null = null;

    for (const row of rows) {
      if (account.tombstones.conversations[row.id]) continue;
      const cursor = this.getConversationCursor(account, row.id);
      if (!this.owns("conversations", row.id, row.createdAt, account, userId)) continue;
      const maxRow = this.db.db
        .prepare("SELECT COALESCE(MAX(id), 0) AS maxId FROM chat_messages WHERE named_agent_owner IS NULL AND session_id = ?")
        .get(row.id) as { maxId: number };
      const maxMessageId = Number(maxRow.maxId) || 0;
      const metaSignature = hashSignature([row.title, row.archivedAt]);
      const pendingMessages = pendingBySession.get(row.id);
      const unchanged =
        cursor &&
        (cursor.metaSignature ?? hashSignature([cursor.updatedAt, cursor.archivedAt])) === metaSignature &&
        cursor.messageMaxId === maxMessageId &&
        !pendingMessages?.size;
      if (unchanged) continue;
      if (entries.length >= CONVERSATION_BATCH_SIZE || messageCount >= MESSAGE_BATCH_SIZE) break;

      const afterId = cursor?.messageMaxId ?? 0;
      const available = MESSAGE_BATCH_SIZE - messageCount;
      if (available <= 0) break;
      const newMessages = this.db.db
        .prepare(
          "SELECT id, role, content, images, created_at AS createdAt FROM chat_messages WHERE named_agent_owner IS NULL AND session_id = ? AND id > ? ORDER BY id ASC LIMIT ?"
        )
        .all(row.id, afterId, Math.min(available, MESSAGE_BATCH_SIZE)) as MessageRow[];
      // 上一轮附件失败的已发送消息需要重新取出来补传：messageKey 不变，服务端按唯一键补写 attachments。
      const resendIds = pendingMessages
        ? [...pendingMessages.keys()].filter((id) => id <= afterId).slice(0, MAX_ATTACHMENT_RESEND_MESSAGES)
        : [];
      const resendMessages =
        resendIds.length > 0
          ? (this.db.db
              .prepare(
                `SELECT id, role, content, images, created_at AS createdAt FROM chat_messages WHERE named_agent_owner IS NULL AND session_id = ? AND id IN (${resendIds
                  .map(() => "?")
                  .join(", ")}) ORDER BY id ASC`
              )
              .all(row.id, ...resendIds) as MessageRow[])
          : [];
      const selected = new Map<number, MessageRow>();
      for (const message of [...resendMessages, ...newMessages]) selected.set(message.id, message);
      const messages = [...selected.values()].sort((a, b) => a.id - b.id);

      const inputs: CloudMessageSyncInput[] = messages.map((message) => {
        const input: CloudMessageSyncInput = {
          messageKey: String(message.id),
          role: message.role === "assistant" || message.role === "system" ? message.role : "user",
          content: cleanText(message.content, 200_000),
          createdAt: message.createdAt,
          modelId: null,
          attachments: []
        };
        attachmentError = this.resolveMessageAttachments(row.id, message, account, uploads, input) ?? attachmentError;
        return input;
      });
      entries.push({
        row,
        messages: inputs,
        newMessageIds: newMessages.map((message) => message.id),
        maxMessageId
      });
      messageCount += inputs.length;
      // 同一轮最多给每个会话一个消息分片；剩余消息由下一批继续，避免重复条目。
      if (entries.length >= CONVERSATION_BATCH_SIZE || messageCount >= MESSAGE_BATCH_SIZE) break;
    }

    if (entries.length === 0) {
      this.saveState();
      return false;
    }

    // 每批最多上传 4 张图片；成功一张立即落盘，失败则留给下一轮补传。
    for (const task of uploads) {
      try {
        const attachmentId = await this.uploadChatAttachment(userId, task.localId, task.image);
        account.attachments[task.localId] = { attachmentId, uploadedAt: Date.now() };
        delete account.pendingAttachments[task.localId];
        task.target.attachments!.push({
          localId: task.localId,
          name: task.image.name,
          mimeType: task.image.mimeType,
          size: task.image.size,
          attachmentId
        });
        this.saveState();
      } catch (err) {
        uploadFailed = true;
        account.pendingAttachments[task.localId] = { sessionId: task.sessionId, messageId: task.messageId };
        account.lastError = safeErrorMessage(err);
        this.attachmentError = account.lastError;
      }
    }
    if (uploads.length > 0) this.pruneAttachmentCache(account);
    if (attachmentError) {
      account.lastError = attachmentError;
      this.attachmentError = attachmentError;
    }
    if (uploads.length > 0 || attachmentError) this.saveState();

    const batch = this.baseBatch();
    batch.conversations = entries.map((entry) => ({
      localId: entry.row.id,
      title: safeText(entry.row.title, 120) || "新对话",
      createdAt: entry.row.createdAt,
      updatedAt: entry.row.updatedAt,
      archivedAt: entry.row.archivedAt,
      messages: entry.messages
    }));
    // 优先保留前面的会话；若单个大会话仍超预算，则从本批末尾减消息。
    while (requestBytes(batch) > MAX_REQUEST_BYTES && (batch.conversations?.length ?? 0) > 1) {
      batch.conversations!.pop();
    }
    while (requestBytes(batch) > MAX_REQUEST_BYTES) {
      const last = batch.conversations?.at(-1);
      // 单条消息不可拆分/截断；若它自身超限，保留并让服务端决定是否接受，
      // 失败时不推进 messageMaxId，避免静默丢失正文。
      if (!last || last.messages.length <= 1) break;
      last.messages.pop();
    }
    await this.sendBatch(userId, batch);
    for (const conversation of batch.conversations ?? []) {
      const entry = entries.find((item) => item.row.id === conversation.localId);
      if (!entry) continue;
      const previous = this.getConversationCursor(account, entry.row.id);
      const sentKeys = new Set(conversation.messages.map((message) => message.messageKey));
      let messageMaxId = Math.min(previous?.messageMaxId ?? 0, entry.maxMessageId);
      for (const id of entry.newMessageIds) {
        if (sentKeys.has(String(id))) messageMaxId = Math.max(messageMaxId, id);
      }
      account.conversations[entry.row.id] = {
        updatedAt: entry.row.updatedAt,
        archivedAt: entry.row.archivedAt,
        metaSignature: hashSignature([entry.row.title, entry.row.archivedAt]),
        messageMaxId
      };
    }
    this.saveState();
    // 附件上传失败时结束本轮扫描，避免同一批附件被立刻重试成死循环；正文已同步，附件下一轮补传。
    return !uploadFailed;
  }

  /** 解析单条消息的图片并按缓存/待上传分流；返回需要记录的附件错误。 */
  private resolveMessageAttachments(
    sessionId: string,
    message: MessageRow,
    account: AccountSyncState,
    uploads: AttachmentUploadTask[],
    input: CloudMessageSyncInput
  ): string | null {
    const images = parseJsonArray(message.images);
    let error: string | null = null;
    images.forEach((raw, index) => {
      const image = parseAttachmentImage(raw, index);
      // 非白名单图片 dataURL（文本/SVG/损坏数据）直接跳过，绝不当作图片上传。
      if (!image) return;
      const localId = `${sessionId}:${message.id}:${index}`;
      const cached = account.attachments[localId];
      if (cached) {
        input.attachments!.push({
          localId,
          name: image.name,
          mimeType: image.mimeType,
          size: image.size,
          attachmentId: cached.attachmentId
        });
        return;
      }
      if (image.size > MAX_ATTACHMENT_BYTES) {
        // 超大文件重试也不会成功，直接放弃并记录错误。
        delete account.pendingAttachments[localId];
        error = `图片超过 8MB，已跳过上传（${localId}）`;
        return;
      }
      account.pendingAttachments[localId] = { sessionId, messageId: message.id };
      if (uploads.length >= ATTACHMENT_UPLOAD_LIMIT) return;
      uploads.push({ localId, sessionId, messageId: message.id, image, target: input });
    });
    return error;
  }

  private pruneAttachmentCache(account: AccountSyncState): void {
    const entries = Object.entries(account.attachments);
    if (entries.length <= ATTACHMENT_CACHE_LIMIT) return;
    entries.sort((a, b) => a[1].uploadedAt - b[1].uploadedAt);
    for (const [localId] of entries.slice(0, entries.length - ATTACHMENT_CACHE_LIMIT)) {
      delete account.attachments[localId];
    }
  }

  private async uploadChatAttachment(
    userId: string,
    localId: string,
    image: ParsedAttachmentImage
  ): Promise<string> {
    const relay = this.assertSameAccount(userId);
    const response = await relay.request("/v1/attachments/upload", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: this.state.installationId,
        localId,
        kind: "chat",
        name: image.name,
        mimeType: image.mimeType,
        data: `data:${image.mimeType};base64,${image.base64}`
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    }, true);
    if (response.status === 401 || response.status === 403) {
      throw new Error(`云端拒绝附件上传（HTTP ${response.status}），保留本地图片并等待会话恢复`);
    }
    if (response.status === 429 || response.status >= 500) {
      throw new Error(`云端附件上传暂时不可用（HTTP ${response.status}）`);
    }
    if (!response.ok) throw new Error(`云端附件上传失败（HTTP ${response.status}）`);
    const result = (await relay.json(response)) as { id?: unknown };
    if (typeof result?.id !== "string" || !result.id) throw new Error("云端附件上传响应缺少 id");
    return result.id;
  }

  private getTaskCursor(account: AccountSyncState, taskId: string): TaskCursor | undefined {
    const cursor = account.tasks[taskId];
    return cursor && typeof cursor === "object" ? cursor : undefined;
  }

  private taskInput(row: TaskRow): CloudTaskSyncInput {
    return {
      taskId: row.id,
      // 提示词同样可能被误粘贴图片 dataURL；只做文本清理，不上传文件内容。
      prompt: cleanText(row.prompt, 100_000),
      title: row.title == null ? null : cleanText(row.title, 160),
      workspacePath: cleanText(row.workspacePath, 1_000),
      status: row.status,
      isolation: row.isolation,
      worktreePath: row.worktreePath,
      branchName: row.branchName,
      baseRef: row.baseRef,
      worktreeState: row.worktreeState,
      round: row.round,
      priority: row.priority,
      claimedBy: row.claimedBy,
      parentTaskId: row.parentTaskId,
      claimMode: row.claimMode,
      expertId: row.expertId,
      groupId: row.groupId,
      botId: row.botId,
      workerId: row.workerId,
      attachmentIds: safeStringArray(parseJsonArray(row.attachmentIdsJson)),
      extraRoots: safeStringArray(parseJsonArray(row.extraRootsJson)),
      requirePlanApproval: row.requirePlanApproval === 1,
      archivedAt: row.archivedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastConversationAt: row.lastConversationAt
    };
  }

  private listFollowUpRows(taskIds: string): FollowUpRow[] {
    return this.db.db
      .prepare(
        "SELECT id, task_id, prompt, expert_id, attachment_ids, model_choice, created_at FROM task_followups WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY id ASC"
      )
      .all(taskIds) as FollowUpRow[];
  }

  private listApprovalRows(taskIds: string): ApprovalRow[] {
    return this.db.db
      .prepare(
        `SELECT id, task_id, action_type, summary, payload, status, resolved_by, created_at, resolved_at
          FROM approvals a WHERE a.task_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM history_retired_approvals r
            WHERE r.task_id=a.task_id AND r.approval_id=a.id) ORDER BY created_at ASC, id ASC`
      )
      .all(taskIds) as ApprovalRow[];
  }

  private followUpInput(row: FollowUpRow): CloudTaskFollowUpSyncInput {
    let modelChoice: Record<string, unknown> | undefined;
    if (row.model_choice) {
      try {
        modelChoice = safeModelChoice(JSON.parse(row.model_choice));
      } catch {
        modelChoice = undefined;
      }
    }
    return {
      localId: String(row.id),
      prompt: cleanText(row.prompt, 100_000),
      expertId: row.expert_id,
      attachmentIds: safeStringArray(parseJsonArray(row.attachment_ids)),
      modelChoice,
      createdAt: row.created_at
    };
  }

  private approvalSignature(row: ApprovalRow): string {
    return hashSignature([
      row.action_type,
      row.summary,
      row.payload,
      row.status,
      row.resolved_by,
      row.created_at,
      row.resolved_at
    ]);
  }

  private approvalInput(row: ApprovalRow): CloudTaskApprovalSyncInput {
    let payload: Record<string, unknown> = {};
    try {
      payload = limitedJson(JSON.parse(row.payload));
    } catch {
      payload = { parseError: true };
    }
    return {
      id: row.id,
      actionType: row.action_type,
      summary: safeText(row.summary, 2_000),
      payload,
      status: row.status,
      resolvedBy: row.resolved_by,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at
    };
  }

  private followUpSignature(row: FollowUpRow): string {
    return hashSignature([row.prompt, row.expert_id, row.attachment_ids, row.model_choice, row.created_at]);
  }

  /** Status and upload traverse the same account-bound queue. Never read
   * another owner's approval payloads or re-create tombstoned tasks. Status
   * is read-only, only an upload pass may claim a previously unowned row. */
  private *taskQueue(userId: string, account: AccountSyncState, claim: boolean) {
    const all = this.db.db.prepare("SELECT id, created_at FROM tasks ORDER BY created_at ASC, id ASC")
      .all() as Array<{ id: string; created_at: number }>;
    const tasks = all.filter(task => this.owns("tasks", task.id, task.created_at, account, userId, claim));
    if (!tasks.length) return;
    const scope = JSON.stringify(tasks.map(task => task.id));
    const followUpsByTask = new Map<string, FollowUpRow[]>();
    for (const row of this.listFollowUpRows(scope)) {
      const list = followUpsByTask.get(row.task_id) ?? [];
      list.push(row);
      followUpsByTask.set(row.task_id, list);
    }
    const approvalsByTask = new Map<string, ApprovalRow[]>();
    for (const row of this.listApprovalRows(scope)) {
      const list = approvalsByTask.get(row.task_id) ?? [];
      list.push(row);
      approvalsByTask.set(row.task_id, list);
    }

    for (const { id } of tasks) {
      const row = this.db.getTask(id);
      if (!row) continue;
      const cursor = this.getTaskCursor(account, id);
      const signature = hashSignature(this.taskInput(row));
      const mainChanged = !cursor || (cursor.signature ?? "") !== signature;
      const eventSince = cursor?.eventSeq ?? 0;
      const followUps = followUpsByTask.get(id) ?? [];
      const changedFollowUps = followUps.filter(
        (item) => account.followUps[`${id}:${item.id}`] !== this.followUpSignature(item)
      );
      const changedApprovals = (approvalsByTask.get(id) ?? []).filter(
        (approval) => account.approvals[approval.id] !== this.approvalSignature(approval)
      );
      const roundsPending = !!this.db.db.prepare("SELECT 1 FROM task_rounds WHERE task_id = ? AND round > ? LIMIT 1")
        .get(id, cursor?.roundsMax ?? 0);
      yield { id, row, cursor, signature, mainChanged, eventSince, changedApprovals, changedFollowUps, roundsPending };
    }
  }

  private async syncOneTaskBatch(userId: string, account: AccountSyncState): Promise<boolean> {
    for (const item of this.taskQueue(userId, account, true)) {
      const { id, row, cursor, signature, mainChanged, eventSince, changedApprovals, changedFollowUps, roundsPending } = item;
      const events = this.db.getTaskEvents({ taskId: id, sinceSeq: eventSince, limit: EVENT_BATCH_SIZE });
      const newRounds = roundsPending ? this.db.listTaskRoundsForSync(id)
        .filter(round => round.round > (cursor?.roundsMax ?? 0)).slice(0, ROUND_BATCH_SIZE) : [];
      if (!mainChanged && events.length === 0 && changedFollowUps.length === 0 && changedApprovals.length === 0 && newRounds.length === 0) {
        continue;
      }

      const batch = this.baseBatch();
      if (mainChanged || !cursor) batch.tasks = [this.taskInput(row)];
      if (events.length > 0) {
        batch.taskEvents = [{
          taskId: id,
          events: events.map((event) => ({
            seq: event.seq,
            createdAt: event.createdAt,
            event: limitedJson(event.event)
          }))
        }];
      }
      if (newRounds.length > 0) {
        batch.taskRounds = [{
          taskId: id,
          rounds: newRounds.map((round) => {
            let execution: unknown = {};
            try {
              execution = JSON.parse(round.execution);
            } catch {
              execution = { parseError: true };
            }
            return { round: round.round, execution: sanitizeTaskRoundExecution(execution) };
          })
        }];
      }
      if (changedFollowUps.length > 0) {
        batch.taskFollowUps = [{ taskId: id, items: changedFollowUps.map((item) => this.followUpInput(item)) }];
      }
      const approvalsToSend = changedApprovals.slice(0, APPROVAL_BATCH_SIZE);
      if (approvalsToSend.length > 0) {
        batch.taskApprovals = [{ taskId: id, items: approvalsToSend.map((item) => this.approvalInput(item)) }];
      }

      // 从末尾剔除超出请求预算的子项；主记录始终保留（其字段本身已有长度上限）。
      const keptEvents = [...(batch.taskEvents?.[0].events ?? [])];
      const keptRounds = [...(batch.taskRounds?.[0].rounds ?? [])];
      const keptFollowUps = [...(batch.taskFollowUps?.[0].items ?? [])];
      const keptApprovals = [...(batch.taskApprovals?.[0].items ?? [])];
      const shrink = () => {
        if (requestBytes(batch) <= MAX_REQUEST_BYTES) return false;
        const candidates: Array<[keyof CloudSyncBatchRequest, number]> = [
          ["taskApprovals", keptApprovals.length],
          ["taskFollowUps", keptFollowUps.length],
          ["taskRounds", keptRounds.length],
          ["taskEvents", keptEvents.length]
        ];
        const nonEmpty = candidates.filter(([, length]) => length > 0);
        // 有主记录时可以暂时丢弃全部子项，下轮重取；只发子记录且仅剩一项时必须保留，
        // 让该类游标实际前进，避免空批次死循环。
        const hasTaskRecord = (batch.tasks?.length ?? 0) > 0;
        if (!hasTaskRecord && nonEmpty.length === 1 && nonEmpty[0][1] === 1) return false;
        const target = nonEmpty[0]?.[0];
        if (target === "taskApprovals") keptApprovals.pop();
        else if (target === "taskFollowUps") keptFollowUps.pop();
        else if (target === "taskRounds") keptRounds.pop();
        else if (target === "taskEvents") keptEvents.pop();
        else return false;
        if (batch.taskEvents?.[0]) batch.taskEvents[0].events = keptEvents;
        if (batch.taskRounds?.[0]) batch.taskRounds[0].rounds = keptRounds;
        if (batch.taskFollowUps?.[0]) batch.taskFollowUps[0].items = keptFollowUps;
        if (batch.taskApprovals?.[0]) batch.taskApprovals[0].items = keptApprovals;
        return true;
      };
      while (shrink()) {
        // 直到请求落入预算或只剩主记录。
      }

      await this.sendBatch(userId, batch);
      const previous = cursor;
      const lastEventSeq = keptEvents.at(-1)?.seq ?? eventSince;
      const next: TaskCursor = {
        updatedAt: row.updatedAt,
        status: row.status,
        round: row.round,
        signature: batch.tasks?.length ? signature : previous?.signature ?? signature,
        eventSeq: Math.max(eventSince, lastEventSeq),
        roundsMax: Math.max(previous?.roundsMax ?? 0, ...keptRounds.map((round) => round.round))
      };
      account.tasks[id] = next;
      for (const item of changedFollowUps) {
        if (keptFollowUps.some((sent) => sent.localId === String(item.id))) {
          account.followUps[`${id}:${item.id}`] = this.followUpSignature(item);
        }
      }
      for (const approval of approvalsToSend) {
        if (keptApprovals.some((sent) => sent.id === approval.id)) {
          account.approvals[approval.id] = this.approvalSignature(approval);
        }
      }
      this.saveState();
      return true;
    }
    return false;
  }

  private computePending(userId: string, account: AccountSyncState): {
    conversations: number;
    tasks: number;
    events: number;
  } {
    const pendingChats = new Set(Object.keys(account.tombstones.conversations).filter(id => !account.tombstones.conversations[id].ackedAt));
    const pendingAttachmentSessions = new Set(
      Object.values(account.pendingAttachments).map((pending) => pending.sessionId)
    );
    const pendingTaskIds = new Set(Object.keys(account.tombstones.tasks).filter(id => !account.tombstones.tasks[id].ackedAt));
    for (const change of this.pendingChanges(userId, account, false)) {
      (change.kind === "messages" ? pendingChats : pendingTaskIds).add(change.localId);
    }
    let events = 0;

    const conversationRows = this.db.db
      .prepare("SELECT id, title, created_at AS createdAt, updated_at AS updatedAt, archived_at AS archivedAt FROM chat_sessions WHERE group_id IS NULL")
      .all() as Array<{ id: string; title: string; createdAt: number; updatedAt: number; archivedAt: number | null }>;
    for (const row of conversationRows) {
      if (!this.owns("conversations", row.id, row.createdAt, account, userId, false)) continue;
      const cursor = this.getConversationCursor(account, row.id);
      const maxRow = this.db.db
        .prepare("SELECT COALESCE(MAX(id), 0) AS maxId FROM chat_messages WHERE named_agent_owner IS NULL AND session_id = ?")
        .get(row.id) as { maxId: number };
      const metaSignature = hashSignature([row.title, row.archivedAt]);
      if (
        !cursor ||
        (cursor.metaSignature ?? "") !== metaSignature ||
        cursor.messageMaxId !== (Number(maxRow.maxId) || 0) ||
        pendingAttachmentSessions.has(row.id)
      ) {
        pendingChats.add(row.id);
      }
    }

    for (const item of this.taskQueue(userId, account, false)) {
      if (item.mainChanged || item.roundsPending || item.changedApprovals.length || item.changedFollowUps.length) {
        pendingTaskIds.add(item.id);
      }
      events += this.db.countTaskEventsAfter(item.id, item.eventSince);
    }
    return { conversations: pendingChats.size, tasks: pendingTaskIds.size, events };
  }

  public getStatus(): CloudSyncStatus {
    const cloud = this.cloud.status();
    const mismatch = !!cloud.userId && !this.matchesRelay(cloud.userId);
    if (!cloud.linked || !cloud.userId || mismatch) {
      return {
        installationId: this.state.installationId,
        linked: false,
        pendingConversations: 0,
        pendingTasks: 0,
        pendingEvents: 0,
        failed: 0,
        lastSuccessAt: null,
        lastError: this.ownershipIssue ?? (mismatch ? "已阻止跨中继历史同步" : cloud.state === "expired" ? "云账号会话已失效，请重新登录" : null),
        syncing: this.running
      };
    }
    const userId = cloud.userId;
    const account = this.state.accounts[userId] ?? emptyAccount();
    let pending = { conversations: 0, tasks: 0, events: 0 };
    try {
      pending = this.computePending(userId, account);
    } catch (err) {
      account.lastError = safeErrorMessage(err);
    }
    return {
      installationId: this.state.installationId,
      linked: true,
      pendingConversations: pending.conversations,
      pendingTasks: pending.tasks,
      pendingEvents: pending.events,
      failed: account.failures,
      lastSuccessAt: account.lastSuccessAt,
      lastError: cloud.issue ?? account.lastError,
      syncing: this.running
    };
  }
}

export const historySync = new HistorySyncManager({ autoStart: false });
