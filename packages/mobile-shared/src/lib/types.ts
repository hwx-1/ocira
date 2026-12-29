/**
 * 契约类型 —— 与 packages/protocol-sdk 唯一真源逐字段对齐（云账号 / 云网关 / 远控 / 引擎 RPC）。
 * 修改协议时必须同步更新本文件。
 */

// ---------- 云账号（cloud.ts） ----------

export interface CloudUser {
  id: string;
  email: string;
  emailVerified: boolean;
  phone?: string | null;
  phoneVerified?: boolean;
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
  INVALID_REFRESH_TOKEN: -33009,
  PHONE_TAKEN: -33010,
  SMS_NOT_CONFIGURED: -33011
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

// ---------- 云端历史（/v1/history/*，与 protocol-sdk/cloud-history 对齐） ----------

export type CloudConversationSource = "cloud" | "desktop" | string;

/** 会话列表项：preview 为末条消息摘要；桌面上行会话携带来源设备。 */
export interface CloudConversationSummary {
  id: string;
  title: string;
  preview: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number | null;
  deviceId?: string;
  deviceName?: string;
  source?: CloudConversationSource;
  hasMore?: boolean;
  nextCursor?: string | null;
}

export interface CloudConversationPage {
  conversations: CloudConversationSummary[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface CloudAttachmentView {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt: number;
  /** 详情接口返回的短期签名地址；可能是相对 /v1/attachments/... 路径。 */
  url?: string;
}

/** 云端历史消息：modelId 仅用于展示「由 xx 生成」。 */
export interface CloudHistoryMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  modelId: string | null;
  createdAt: number;
  messageKey?: string | null;
  attachments?: CloudAttachmentView[];
}

export interface CloudMessagePage {
  historyRevision?: number;
  conversationId?: string;
  messages: CloudHistoryMessage[];
  hasMore: boolean;
  nextCursor: string | null;
}

/** 兼容移动端既有命名；列表与详情已切换到 /v1/history。 */
export type ChatConversationSummary = CloudConversationSummary;
export type ChatHistoryMessage = CloudHistoryMessage;

export interface CloudTaskSummary {
  id: string;
  deviceId: string;
  deviceName?: string;
  prompt: string;
  title?: string | null;
  workspacePath: string;
  workspaceName?: string;
  status: string;
  isolation?: string;
  branchName?: string | null;
  round?: number;
  priority?: number;
  expertId?: string | null;
  archivedAt?: number | null;
  createdAt: number;
  updatedAt: number;
  /** 最近一条持久化对话的时间，不受重命名、归档或任务状态变化影响。 */
  lastConversationAt?: number;
  syncedAt?: number;
}

export interface CloudTaskPage {
  tasks: CloudTaskSummary[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface CloudTaskEventView {
  seq: number;
  taskId: string;
  event: Record<string, unknown>;
  createdAt: number;
}

export interface CloudTaskRoundView {
  round: number;
  execution: Record<string, unknown>;
  createdAt: number;
}

export interface CloudTaskFollowUpView {
  id: string;
  prompt: string;
  expertId?: string | null;
  attachmentIds: string[];
  modelChoice?: unknown;
  createdAt: number;
}

export interface CloudTaskApprovalView {
  id: string;
  actionType: string;
  summary: string;
  payload: Record<string, unknown>;
  status: string;
  resolvedBy?: string | null;
  createdAt: number;
  resolvedAt?: number | null;
}

export interface CloudTaskDetail {
  task: CloudTaskSummary;
  rounds: CloudTaskRoundView[];
  followUps: CloudTaskFollowUpView[];
  approvals: CloudTaskApprovalView[];
}

export interface CloudTaskEventPage {
  historyRevision?: number;
  events: CloudTaskEventView[];
  hasMore: boolean;
  nextBeforeSeq: number | null;
  lastSeq: number | null;
}

export interface ChatMemoryPreferences {
  memoryEnabled: boolean;
  memoryAutoGenerate: boolean;
  memoryRevision: string;
}

export interface ChatMemoryItem {
  id: string;
  content: string;
  createdAt: number;
}

export interface ChatBillingOverview {
  plan: { id: string; name: string };
  balance: number;
  planExpiresAt: number | null;
  usage30d: { requests: number; credits: number };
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

export type TaskStatus = "waiting_input" | "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";

/** Small task-scoped view. The host resolves the owning Bot run and the current execution. */
export interface TaskBotReview {
  taskId: string;
  attemptId: string;
  round: number;
  botName: string;
  state: "pending" | "accepted" | "returned" | "superseded";
  decidedAt?: number;
  canReview: boolean;
  canFollowUp: boolean;
  passedChecks: number;
  totalChecks: number;
  delivery?: "task_branch" | "workspace" | "draft" | "applied";
  commitSha?: string;
  pullRequest?: { repository: string; pullNumber: number; headSha: string };
}

export interface TaskSummary {
  id: string;
  botReview?: TaskBotReview;
  prompt: string;
  title?: string | null;
  requirePlanApproval?: boolean;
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
  /** 最近一条持久化对话的时间，不受重命名、归档或任务状态变化影响。 */
  lastConversationAt?: number;
}

export interface DagPlanNode {
  id: string;
  title: string;
  expertId: string;
  instruction: string;
  dependsOn: string[];
  isVerificationStep: boolean;
}

export interface DagPlan {
  goalSummary: string;
  nodes: DagPlanNode[];
}

export interface PendingApproval {
  approvalId: string;
  taskId: string;
  actionType: string;
  summary: string;
  payload: {
    command?: string;
    filePath?: string;
    unifiedDiff?: string;
    rootPath?: string;
    rootName?: string;
    plan?: DagPlan;
    round?: number;
    frontApp?: string;
    x?: number;
    y?: number;
    text?: string;
    keys?: string;
    direction?: "up" | "down";
    amount?: number;
    reason?: string;
    source?: "agent" | "remote";
  };
  status?: "pending" | "approved" | "rejected" | "expired";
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
  hasMore?: boolean;
  nextSinceSeq?: number;
  historyPruned?: boolean;
  nextBeforeSeq?: number | null;
  firstSeq?: number | null;
  lastSeq?: number | null;
}

export interface QueuedFollowUp {
  id: number;
  taskId: string;
  prompt: string;
  expertId?: string;
  attachmentIds: string[];
  modelChoice?: TaskModelChoice;
  createdAt: number;
}

export interface RemoteScreenshotResult {
  dataUrl: string;
  width: number;
  height: number;
  logicalWidth: number;
  logicalHeight: number;
  frontApp: string;
  capturedAt: number;
}

export type RemoteComputerSessionMode = "view" | "control";

export interface RemoteComputerSessionInfo {
  active: boolean;
  sessionId?: string;
  mode?: RemoteComputerSessionMode;
  createdAt?: number;
  expiresAt?: number;
  streaming?: boolean;
  fps?: number;
  frontApp?: string;
}

export interface AttachmentInfo {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt: number;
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

/** 桌面端任务可选模型（models.snapshot.taskModels）：id = 通道/待激活条目 id，直接作为 modelChoice.modelId */
export interface TaskModelOption {
  id: string;
  displayName: string;
  source: "official" | "byok";
  actualModelName: string;
  logicalModelId?: string;
  /** 第三方进程 Provider 的来源限定插件 ID；旧 Daemon 不返回此字段。 */
  providerId?: string;
  capabilities: string[];
  pricing?: { inputPer1k: number; outputPer1k: number };
  enabled: boolean;
  available: boolean;
  unavailableReason?: string;
}

export interface TaskModelChoice {
  mode: "auto" | "manual";
  modelId?: string;
}

export interface MobileBotInfo {
  id: string;
  name: string;
  avatar: string;
  enabled: boolean;
}

export interface MobileGroupStep {
  id: string;
  title: string;
  status: string;
  taskId: string | null;
  botId: string | null;
}

export interface MobileGroupThread {
  id: string;
  title: string;
  isDefault: boolean;
  updatedAt: number;
}

export interface MobileGroupInfo {
  pending?: boolean;
  running?: boolean;
  lastMessage?: { id: number; botId: string | null; createdAt: number; content: string };
  coordinatorBotId?: string | null;
  id: string;
  name: string;
  projectName?: string;
  projectPath?: string;
  isolation: "local" | "worktree";
  memberIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface MobileGroupMemberStatus {
  threadId?: string;
  botId: string;
  taskId: string | null;
  status: string;
  updatedAt: number;
}

export interface MobileDecisionGateOption {
  key: string;
  label: string;
  description?: string;
}

export interface MobileDecisionGateView {
  threadId?: string;
  id: string;
  groupId: string;
  taskId: string | null;
  boardTaskId: string | null;
  botId: string | null;
  question: string;
  options: MobileDecisionGateOption[];
  status: "pending" | "resolved" | "rejected" | "cancelled";
  selectedOption: string | null;
  note: string | null;
  resolvedBy: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

export interface MobileGroupMessageView {
  id: number;
  groupId: string;
  sender: "user" | "bot" | "system";
  botId: string | null;
  kind: "text" | "progress" | "result" | "approval" | "board" | "collab" | "gate";
  content: string;
  taskId: string | null;
  meta: Record<string, unknown> | null;
  createdAt: number;
}
