/**
 * Orca 式 Bots：持久身份文件、自动化触发器与运行审计。
 * 所有时间戳均为 Unix ms；View 不暴露数据库行结构。
 */

export type BotApprovalMode = "manual" | "policy";
export type BotFileKind = "SOUL.md" | "MEMORY.md";
export type BotTriggerType = "manual" | "schedule" | "webhook";
export type BotRunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "skipped";

export type BotEventFilterOp = "equals" | "contains" | "in";

export interface BotEventFilterRule {
  /** 点路径，如 action、repository.full_name、pull_request.draft */
  path: string;
  op: BotEventFilterOp;
  value: string | number | boolean | Array<string | number | boolean>;
}

/** 通用 Webhook 过滤：所有条件按 AND 组合；events 为空表示接收全部事件 */
export interface BotWebhookFilter {
  events?: string[];
  type?: string;
  rules?: BotEventFilterRule[];
}

export interface BotInfo {
  id: string;
  name: string;
  avatar: string;
  expertId: string;
  /** 兼容旧版：同时作为 SOUL 的补充设定注入 */
  persona: string;
  preferredModelId: string | null;
  /** Bot 文件目录（绝对路径） */
  directory: string;
  /** 默认代码项目；null = 由自动化单独指定或回退首个项目 */
  projectPath: string | null;
  enabled: boolean;
  /** manual = 自动任务也必须人工审批；policy = 沿用全局审批策略 */
  approvalMode: BotApprovalMode;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface BotFileView {
  botId: string;
  file: BotFileKind;
  path: string;
  content: string;
  updatedAt: number;
}

export interface BotAutomation {
  id: string;
  botId: string;
  name: string;
  prompt: string;
  enabled: boolean;
  triggerType: BotTriggerType;
  projectPath: string | null;
  /** 群聊 ID；缺省或 null 时每次运行写入 Bot 的独立会话。 */
  groupId?: string | null;
  isolation: "worktree" | "local";
  /** 5 段 cron，或 hourly/daily/weekdays/weekly 预设 */
  schedule: string | null;
  timezone: string;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastRunStatus: BotRunStatus | null;
  webhookToken: string | null;
  webhookFilter: BotWebhookFilter;
  requireSignature: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 仅创建/轮换时返回一次完整签名密钥 */
export interface BotWebhookSecret {
  automation: BotAutomation;
  webhookUrl: string;
  signingKey: string;
}

export interface BotRun {
  id: string;
  automationId: string;
  botId: string;
  triggerType: BotTriggerType;
  status: BotRunStatus;
  scheduledKey: string | null;
  deliveryId: string | null;
  eventName: string | null;
  taskId: string | null;
  workerId: string | null;
  projectPath: string | null;
  prompt: string;
  result: string | null;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
}

export interface BotWebhookStatus {
  enabled: boolean;
  running: boolean;
  lastError?: string | null;
  host: string;
  port: number;
  baseUrl: string;
  /** 公网/隧道地址（若配置），否则等于 baseUrl */
  publicBaseUrl: string;
}

export interface BotWebhookResult {
  runId: string | null;
  status: BotRunStatus | "accepted" | "ignored" | "duplicate";
  duplicate?: boolean;
  reason?: string;
}

export interface CreateBotInput {
  name: string;
  avatar?: string;
  expertId: string;
  persona?: string;
  preferredModelId?: string;
  projectPath?: string | null;
  enabled?: boolean;
  approvalMode?: BotApprovalMode;
}

export interface UpdateBotInput {
  botId: string;
  name?: string;
  avatar?: string;
  expertId?: string;
  persona?: string;
  preferredModelId?: string | null;
  projectPath?: string | null;
  enabled?: boolean;
  approvalMode?: BotApprovalMode;
}

export interface SaveBotFileInput {
  botId: string;
  file: BotFileKind;
  content: string;
}

export interface CreateBotTaskInput {
  botId: string;
  sessionId?: string;
  projectPath?: string;
  prompt: string;
}

export interface BotTaskCreatedResult {
  sessionId: string;
  taskId: string;
  workerId: string;
}

export interface CreateBotAutomationInput {
  botId: string;
  name: string;
  prompt: string;
  triggerType: BotTriggerType;
  enabled?: boolean;
  projectPath?: string | null;
  groupId?: string | null;
  isolation?: "worktree" | "local";
  schedule?: string | null;
  timezone?: string;
  webhookFilter?: BotWebhookFilter;
  requireSignature?: boolean;
}

export interface UpdateBotAutomationInput extends Partial<Omit<CreateBotAutomationInput, "botId">> {
  automationId: string;
}

export interface BotRunListResult {
  runs: BotRun[];
  total: number;
}

export interface BotAutomationListResult {
  automations: BotAutomation[];
  webhook: BotWebhookStatus;
}

export interface BotRunCreatedResult {
  run: BotRun;
  duplicated?: boolean;
}
