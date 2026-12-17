/**
 * Orca 式 Bots：持久身份文件、自动化触发器与运行审计。
 * 所有时间戳均为 Unix ms；View 不暴露数据库行结构。
 */

import type { ReasoningEffort } from "./model-pool.js";
import type { TaskCheckpoint } from "./rpc.js";

export type BotApprovalMode = "manual" | "policy";
export type BotFileKind = "SOUL.md" | "MEMORY.md";
export type BotTriggerType = "manual" | "schedule" | "webhook";
export type BotTemplateCategory = "coding" | "releases" | "support" | "planning" | "ops" | "personal";

/** 只有手动选择的专家参与执行。旧版默认值只用于提示用户恢复，不参与路由。 */
export interface BotExpertSelection {
  expertId: string | null;
  expertBinding?: "none" | "manual" | "legacy";
  legacyExpertId?: string | null;
}

/** 新建 Bot 首次对话的系统启动消息前缀；UI 会将其渲染为友好的初始化提示条。 */
export const BOT_CREATED_KICKOFF = "MyAgent: you were just created. Start your first-run setup.";

export function isBotCreatedKickoff(text: string): boolean {
  return text.trim().startsWith(BOT_CREATED_KICKOFF);
}

export interface BotTemplateSkill {
  id: string;
  name: string;
  line: string;
  content: string;
}

export interface BotTemplateScheduleDraft {
  id: string;
  name: string;
  when: string;
  what: string;
  /** 5 段 cron 或 hourly/daily/weekdays/weekly 预设 */
  schedule: string;
  prompt: string;
  isolation?: "worktree" | "local";
}

export interface BotTemplateEventDraft {
  id: string;
  name: string;
  source: string;
  event: string;
  prompt: string;
  webhookFilter?: BotWebhookFilter;
}

export interface BotTemplate {
  id: string;
  category: BotTemplateCategory;
  name: string;
  line: string;
  firstChat: string;
  avatar: string;
  accentColor: string;
  watches: string;
  does: string;
  reports: string;
  connectors: string[];
  skills: BotTemplateSkill[];
  schedules: BotTemplateScheduleDraft[];
  events: BotTemplateEventDraft[];
  example: string[];
}

export interface BotSkillView {
  id: string;
  name: string;
  path: string;
  content: string;
  updatedAt: number;
}

export interface BotMemoryTopicView {
  topic: string;
  title: string;
  path: string;
  content: string;
  summary: string;
  updatedAt: number;
}

/**
 * 可安全分享/迁移的 Bot 配置包。
 * 绝不包含私人 MEMORY.md、memory/*、Webhook Token/签名密钥或本机绝对路径。
 */
export interface BotPackageBundle extends BotExpertSelection {
  version: 1;
  exportedAt: number;
  name: string;
  avatar: string;
  accentColor?: string | null;
  persona: string;
  approvalMode: BotApprovalMode;
  soul: string;
  skills: Array<{
    id: string;
    content: string;
  }>;
  automations: Array<{
    name: string;
    prompt: string;
    triggerType: BotTriggerType;
    isolation: "worktree" | "local";
    schedule: string | null;
    timezone: string;
    webhookFilter: BotWebhookFilter;
    requireSignature: boolean;
  }>;
}

export interface ImportBotBundleInput {
  bundle: BotPackageBundle;
  name?: string;
  projectPath?: string | null;
}

export type BotChatActionProposal =
  | {
      type: "update_soul";
      title?: string;
      summary?: string;
      content: string;
    }
  | {
      type: "append_memory";
      title?: string;
      summary?: string;
      entry: string;
    }
  | {
      type: "save_topic_memory";
      title?: string;
      summary?: string;
      topic: string;
      content: string;
    }
  | {
      type: "enable_automation";
      title?: string;
      summary?: string;
      automationId: string;
      enabled?: boolean;
    }
  | {
      type: "create_automation";
      title?: string;
      summary?: string;
      name: string;
      prompt: string;
      triggerType: BotTriggerType;
      schedule?: string | null;
      isolation?: "worktree" | "local";
      enabled?: boolean;
    };

const BOT_ACTION_FENCE_RE = /```myagent-bot-action\s*\n([\s\S]*?)```/g;

function normalizeProposal(raw: unknown): BotChatActionProposal | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const type = typeof obj.type === "string" ? obj.type.trim() : "";
  const title = typeof obj.title === "string" ? obj.title.trim() : undefined;
  const summary = typeof obj.summary === "string" ? obj.summary.trim() : undefined;

  if (type === "update_soul" && typeof obj.content === "string" && obj.content.trim()) {
    return { type, title, summary, content: obj.content.trim() };
  }
  if (type === "append_memory" && typeof obj.entry === "string" && obj.entry.trim()) {
    return { type, title, summary, entry: obj.entry.trim() };
  }
  if (
    type === "save_topic_memory" &&
    typeof obj.topic === "string" &&
    obj.topic.trim() &&
    typeof obj.content === "string" &&
    obj.content.trim()
  ) {
    return { type, title, summary, topic: obj.topic.trim(), content: obj.content.trim() };
  }
  if (type === "enable_automation" && typeof obj.automationId === "string" && obj.automationId.trim()) {
    return {
      type,
      title,
      summary,
      automationId: obj.automationId.trim(),
      enabled: obj.enabled !== false
    };
  }
  if (
    type === "create_automation" &&
    typeof obj.name === "string" &&
    obj.name.trim() &&
    typeof obj.prompt === "string" &&
    obj.prompt.trim()
  ) {
    const triggerType: BotTriggerType =
      obj.triggerType === "schedule" || obj.triggerType === "webhook" ? obj.triggerType : "manual";
    return {
      type,
      title,
      summary,
      name: obj.name.trim(),
      prompt: obj.prompt.trim(),
      triggerType,
      schedule: typeof obj.schedule === "string" ? obj.schedule.trim() : null,
      isolation: obj.isolation === "local" ? "local" : "worktree",
      enabled: obj.enabled !== false
    };
  }
  return null;
}

/** 从 Bot 回复文本中提取结构化操作提案，并剥离原始 JSON 代码块以便展示为交互卡片。 */
export function extractBotActionProposals(text: string): {
  cleanText: string;
  proposals: BotChatActionProposal[];
} {
  if (!text.includes("```myagent-bot-action")) return { cleanText: text, proposals: [] };
  const proposals: BotChatActionProposal[] = [];
  const cleanText = text
    .replace(BOT_ACTION_FENCE_RE, (full, body: string) => {
      try {
        const parsed = JSON.parse(body.trim()) as unknown;
        const list = Array.isArray(parsed) ? parsed : [parsed];
        let matched = 0;
        for (const item of list) {
          const proposal = normalizeProposal(item);
          if (proposal) {
            proposals.push(proposal);
            matched += 1;
          }
        }
        return matched > 0 ? "" : full;
      } catch {
        return full;
      }
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { cleanText, proposals };
}
export type BotRunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_input"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "skipped";

export function botRunNeedsAttention(status: BotRunStatus): boolean {
  return status === "waiting_approval" || status === "waiting_input";
}

export function isBotRunActive(status: BotRunStatus): boolean {
  return status === "running" || status === "queued" || botRunNeedsAttention(status);
}

export type BotReviewDecision = "accepted" | "returned";
export interface BotRunReview {
  attemptId: string;
  state: "pending" | "superseded" | BotReviewDecision;
  decidedAt?: number;
}

export const botRunBuckets = ["decision", "tracking", "review", "history"] as const;
export type BotRunBucket = typeof botRunBuckets[number];

export function botRunBucket(run: Pick<BotRun, "status" | "review">): BotRunBucket {
  if (botRunNeedsAttention(run.status)) return "decision";
  if (isBotRunActive(run.status)) return "tracking";
  if (run.status === "completed" && run.review?.state === "pending") return "review";
  return "history";
}

export type BotEventFilterOp = "equals" | "contains" | "in";

export interface BotEventFilterRule {
  /** 点路径，如 action、repository.full_name、pull_request.draft */
  path: string;
  op: BotEventFilterOp;
  value: string | number | boolean | Array<string | number | boolean>;
}

export interface GitHubCheckTarget {
  repository: string;
  pullNumber: number;
  ignoreActor?: string;
}

export interface GitHubCheckSource {
  repository: string;
  pullNumber: number;
  headSha: string;
  checkId: number;
  checkName: string;
  pullUrl: string;
}

/** Strict opt-in for public, same-repository PR checks. Never read a host name from the event. */
export function parseGitHubCheckTarget(value: unknown): GitHubCheckTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("请指定 GitHub 仓库和 PR 编号");
  const { repository, pullNumber, ignoreActor } = value as GitHubCheckTarget;
  if (typeof repository !== "string" || !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i.test(repository) ||
    /^\.{1,2}$/.test(repository.split("/")[1])) throw new Error("请使用 owner/repo 格式的 GitHub 仓库名");
  if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) throw new Error("PR 编号必须是正整数");
  if (ignoreActor !== undefined && (typeof ignoreActor !== "string" || !/^[a-z\d-]{1,80}(?:\[bot\])?$/i.test(ignoreActor))) {
    throw new Error("请填写要忽略的 GitHub 用户名或 Bot 名称");
  }
  return { repository: repository.toLowerCase(), pullNumber, ...(ignoreActor && { ignoreActor: ignoreActor.toLowerCase() }) };
}

/** 通用 Webhook 过滤：所有条件按 AND 组合；events 为空表示接收全部事件 */
export interface BotWebhookFilter {
  /** GitHub native signatures and a verified, same-repository PR. Off unless selected. */
  gitHubCheck?: GitHubCheckTarget;
  events?: string[];
  type?: string;
  rules?: BotEventFilterRule[];
}

export interface BotInfo extends BotExpertSelection {
  id: string;
  name: string;
  avatar: string;
  /** 角色与职责摘要。SOUL.md 保存完整设定，描述本身不授权工具。 */
  persona: string;
  preferredModelId: string | null;
  reasoningEffort?: ReasoningEffort;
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
  gitHubCheck?: GitHubCheckSource;
  /** Current progress or the immutable receipt of this run. Older runs may lack proof. */
  checkpoint?: TaskCheckpoint;
  /** A user decision about the recorded result. It never authorizes a tool or a merge. */
  review?: BotRunReview;
  id: string;
  automationId: string;
  botId: string;
  triggerType: BotTriggerType;
  status: BotRunStatus;
  scheduledKey: string | null;
  /** Original instant and cycle timezone, not the current automation's settings. */
  scheduledAt?: number;
  scheduledTimezone?: string;
  /** Submission is not a delivery receipt. Only unresolved delivery problems are exposed here. */
  reminderIssue?: "unknown" | "exhausted";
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
  /** 省略或 null 时按 Bot 自己的职责执行，模板不绑定专家。 */
  expertId?: string | null;
  persona?: string;
  preferredModelId?: string;
  reasoningEffort?: ReasoningEffort;
  projectPath?: string | null;
  enabled?: boolean;
  approvalMode?: BotApprovalMode;
  /** 可选：基于内置模板创建时传入模板 ID */
  templateId?: string | null;
  /** 结构化职责摘要（写入初始 SOUL.md） */
  watches?: string;
  does?: string;
  reports?: string;
  /** 从模板保留的技能 ID 列表；省略表示全部保留 */
  keepSkills?: string[];
  /** 是否自动创建模板附带的定时自动化（默认关闭状态，安全可控） */
  createSchedules?: boolean;
  /** 是否自动创建模板附带的 Webhook/事件自动化（默认关闭状态） */
  createEvents?: boolean;
  /** Bot 视觉主题色带（写入 bot.json） */
  accentColor?: string;
}

export interface UpdateBotInput {
  botId: string;
  name?: string;
  avatar?: string;
  /** 省略保留原绑定，传 null 解除绑定。 */
  expertId?: string | null;
  persona?: string;
  preferredModelId?: string | null;
  reasoningEffort?: ReasoningEffort;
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
