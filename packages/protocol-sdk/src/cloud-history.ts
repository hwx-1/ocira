import { z } from "zod";

/**
 * 三端云端历史契约（REST + Daemon 同步批次）。
 * 所有资源归属均以 accessToken 的 userId 为准；请求体不接受 userId。
 */

export type CloudConversationSource = "cloud" | "desktop";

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
  source?: CloudConversationSource | string;
  hasMore?: boolean;
  nextCursor?: string | null;
}

export interface CloudAttachmentView {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt: number;
  /** 仅在读取详情时短时返回；列表不返回长期对象地址。 */
  url?: string;
}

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
  conversationId: string;
  messages: CloudHistoryMessage[];
  hasMore: boolean;
  nextCursor: string | null;
}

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

/** Daemon → cloud-relay 的单条会话；localId 与 messageKey 仅在该设备内幂等。 */
export interface CloudConversationSyncInput {
  localId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number | null;
  messages: CloudMessageSyncInput[];
}

export interface CloudMessageSyncInput {
  /** 本地 chat_messages.id 的字符串形式；同一会话内稳定。 */
  messageKey: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: number;
  modelId?: string | null;
  attachments?: CloudAttachmentSyncInput[];
}

export interface CloudAttachmentSyncInput {
  localId: string;
  name: string;
  mimeType: string;
  size: number;
  /** 已通过上传接口就绪的云端附件 id；不接受 objectKey 或密钥。 */
  attachmentId: string;
}

export interface CloudConversationDeleteInput {
  localId: string;
  deletedAt: number;
}

export interface CloudTaskSyncInput {
  taskId: string;
  prompt: string;
  title?: string | null;
  workspacePath: string;
  status: string;
  isolation?: string;
  worktreePath?: string | null;
  branchName?: string | null;
  baseRef?: string | null;
  worktreeState?: string | null;
  round?: number;
  priority?: number;
  claimedBy?: string | null;
  parentTaskId?: string | null;
  claimMode?: string;
  expertId?: string | null;
  groupId?: string | null;
  botId?: string | null;
  workerId?: string | null;
  attachmentIds?: string[];
  extraRoots?: string[];
  requirePlanApproval?: boolean;
  archivedAt?: number | null;
  createdAt: number;
  updatedAt: number;
  /** 最近一条持久化对话的时间，不受重命名、归档或任务状态变化影响。 */
  lastConversationAt?: number;
}

export interface CloudTaskEventSyncInput {
  seq: number;
  createdAt: number;
  event: Record<string, unknown>;
}

export interface CloudTaskRoundSyncInput {
  round: number;
  execution: Record<string, unknown>;
  createdAt?: number;
}

export interface CloudTaskFollowUpSyncInput {
  localId: string;
  prompt: string;
  expertId?: string | null;
  attachmentIds?: string[];
  modelChoice?: unknown;
  createdAt: number;
}

export interface CloudTaskApprovalSyncInput {
  id: string;
  actionType: string;
  summary: string;
  payload: Record<string, unknown>;
  status: string;
  resolvedBy?: string | null;
  createdAt: number;
  resolvedAt?: number | null;
}

const counter = z.number().int().safe().nonnegative();
const identity = { seq: counter.positive(), localId: z.string().trim().min(1).max(160) };
/** Stable local ranges, bounded at mutation time. No message content in the journal. */
export const CloudHistoryChangeSchema = z.discriminatedUnion("kind", [
  z.object({ ...identity, kind: z.literal("messages"), fromId: counter.positive(),
    throughId: counter.positive(), resetTitle: z.boolean().optional(), keep: z.array(counter.positive()).max(500).optional() }),
  z.object({ ...identity, kind: z.literal("rewrite"), fromRound: counter.positive(),
    fromSeq: counter, throughSeq: counter, preserveOperations: z.boolean(),
    resolveLegacyBoundary: z.boolean().optional(), approvalIds: z.array(z.string().min(1).max(160)).optional() }),
  z.object({ ...identity, kind: z.literal("followUp"), followUpId: counter.positive() })
]);
export type CloudHistoryChange = z.infer<typeof CloudHistoryChangeSchema>;

export interface CloudSyncBatchRequest {
  /** Monotonic per user and installation. Changes are sent separately from append batches. */
  historyRevision?: number;
  previousRevision?: number;
  historyChanges?: CloudHistoryChange[];
  installationId: string;
  deviceName?: string;
  platform?: string;
  appVersion?: string;
  /** 服务端已处理的会话/任务游标，可用于日志与后续增量协议；幂等仍以唯一键为准。 */
  cursor?: string;
  conversations?: CloudConversationSyncInput[];
  conversationDeletes?: CloudConversationDeleteInput[];
  tasks?: CloudTaskSyncInput[];
  taskDeletes?: CloudConversationDeleteInput[];
  taskEvents?: Array<{ taskId: string; events: CloudTaskEventSyncInput[] }>;
  taskRounds?: Array<{ taskId: string; rounds: CloudTaskRoundSyncInput[] }>;
  taskFollowUps?: Array<{ taskId: string; items: CloudTaskFollowUpSyncInput[] }>;
  taskApprovals?: Array<{ taskId: string; items: CloudTaskApprovalSyncInput[] }>;
}

export interface CloudSyncBatchResult {
  historyRevision?: number;
  accepted: true;
  serverTime: number;
  conversations: number;
  messages: number;
  tasks: number;
  events: number;
  tombstones: number;
}

export interface CloudSyncStatus {
  installationId: string;
  linked: boolean;
  pendingConversations: number;
  pendingTasks: number;
  pendingEvents: number;
  failed: number;
  lastSuccessAt: number | null;
  lastError: string | null;
  syncing: boolean;
}
