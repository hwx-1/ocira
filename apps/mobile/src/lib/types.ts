/**
 * 契约类型 —— 与 packages/protocol-sdk 唯一真源逐字段对齐（云账号 / 云网关 / 远控 / 引擎 RPC）。
 * 修改协议时必须同步更新本文件。
 */

// ---------- 云账号（cloud.ts） ----------

export interface CloudUser {
  id: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  createdAt: number;
}

export interface CloudSession {
  accessToken: string;
  refreshToken: string;
  /** 毫秒时间戳 */
  accessExpiresAt: number;
  refreshExpiresAt: number;
  user: CloudUser;
}

/** CLOUD_ERRORS（-33001 ~ -33009） */
export const CLOUD_ERRORS = {
  EMAIL_TAKEN: -33001,
  EMAIL_NOT_VERIFIED: -33002,
  INVALID_CREDENTIALS: -33003,
  INVALID_CODE: -33004,
  RATE_LIMITED: -33005,
  UNAUTHORIZED: -33006,
  OAUTH_NOT_CONFIGURED: -33008,
  INVALID_REFRESH_TOKEN: -33009
} as const;

// ---------- 云网关模型目录（/v1/ai/models） ----------

export interface CloudModel {
  id: string;
  displayName: string;
  inputPer1k: number;
  outputPer1k: number;
  /** 官方通道当前是否可调用（协议不匹配或通道全挂时为 false） */
  available: boolean;
  capabilities: string[];
}

export interface ChatWireMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

// ---------- 远程操作（remote.ts） ----------

export interface RemotePairingRecord {
  pairingId: string;
  /** 宿主在中继上的 id（握手上下文绑定用，防跨宿主重放） */
  hostId?: string;
  clientToken: string;
  /** v1：端到端对称密钥（base64url），只存本机安全存储 */
  key?: string;
  /** v2：配对时 pin 的宿主长期公钥（标准 base64） */
  hostPublicKeyB64?: string;
  /** 配对协议版本：1 = 静态密钥；2 = 握手式端到端加密。缺省按 1 处理 */
  v?: 1 | 2;
  hostName: string;
  platform: string;
  relay: string;
  pairedAt: number;
  /** 事件流续订 token 与已确认 seq（宿主支持 remote.stream.resume.v1 时使用） */
  lastStreamToken?: string;
  lastSeq?: number;
}

export interface RemoteClaimResult {
  pairingId: string;
  hostId: string;
  hostName: string;
  platform: string;
  clientToken: string;
  hostPublicKeyB64?: string;
  protocolVersion?: number;
  capabilities?: string[];
  minClientProtocolVersion?: number;
}

// ---------- 引擎 RPC 视图（rpc.ts） ----------

export type TaskStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";

export interface TaskSummary {
  id: string;
  prompt: string;
  workspacePath: string;
  /** 附加根：各自独立 Git 仓库，直接访问原目录、无工作树隔离；缺省 = 单根 */
  extraRoots?: string[];
  status: TaskStatus;
  isolation: "local" | "worktree";
  worktreePath: string | null;
  branchName: string | null;
  baseRef: string | null;
  worktreeState: "active" | "applied" | "discarded" | null;
  round: number;
  priority: number;
  claimedBy: string | null;
  parentTaskId: string | null;
  claimMode: "auto" | "manual";
  expertId: string | null;
  modelName?: string;
  archivedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface PendingApproval {
  approvalId: string;
  taskId: string;
  actionType: string;
  summary: string;
  payload: { command?: string; filePath?: string; unifiedDiff?: string; rootPath?: string; rootName?: string };
  createdAt: number;
}

export interface ProjectInfo {
  path: string;
  name: string;
  createdAt: number;
}

export interface WorktreeDiffResult {
  taskId: string;
  branch: string;
  baseRef: string;
  worktreePath: string;
  state: "active" | "applied" | "discarded";
  changedFiles: number;
  diffStat: string;
  diff: string;
}

export interface BackgroundJobInfo {
  id: string;
  taskId: string;
  workspacePath: string;
  command: string;
  pid: number | null;
  status: "running" | "terminating" | "completed" | "failed" | "killed" | "exited" | "interrupted";
  exitCode: number | null;
  logPath: string;
  createdAt: number;
  updatedAt: number;
}

export interface JobOutputResult {
  content?: string;
  nextOffset?: number;
  size?: number;
  status?: BackgroundJobInfo["status"];
  exitCode?: number | null;
  error?: string;
}

export interface GitStatusEntry {
  status: string;
  path: string;
}

export interface GitStatusResult {
  branch?: string;
  ahead?: number;
  behind?: number;
  files?: GitStatusEntry[];
  clean?: boolean;
}

/** daemon.event：任务级事件带全局递增 seq，客户端据此去重 */
export interface DaemonEvent {
  type: string;
  taskId?: string;
  seq?: number;
  [key: string]: unknown;
}

/** task.events 返回：按 seq 升序的持久化事件 */
export interface TaskEventRecord {
  seq: number;
  taskId: string;
  event: DaemonEvent;
}

export interface TaskEventsResult {
  events: TaskEventRecord[];
}

/** task.list 的「快照 + 行增量」同步结果（仅在带 acceptRowDelta 时返回） */
export interface TaskListSyncResult {
  snapshotId: string;
  unchanged?: true;
  rows?: TaskSummary[];
  rowHashes?: string[];
  delta?: { upserts: TaskSummary[]; removes: string[] };
  /** 宿主当前的行顺序（增量时据此重排） */
  order?: string[];
  serverTime: number;
}

export interface RemoteSubscribeResult {
  streamToken: string;
  epoch: number;
  resumedFromSeq: number;
  headSeq: number;
  capabilities: string[];
}

/** 交互式终端（terminal.list / terminal.attach） */
export interface TerminalInfo {
  terminalId: string;
  cwd: string;
  shell: string;
  pid: number;
  cols: number;
  rows: number;
}

export interface TerminalAttachResult {
  terminalId: string;
  info: TerminalInfo;
  snapshot: string;
}

export interface TerminalInputLease {
  granted: boolean;
  holder: string | null;
  expiresAt: number | null;
}
