import type { GuardianApprovalReviewStatus } from "./vendor/GuardianApprovalReviewStatus.js";
import { z } from "zod";
import type { ComputerActionType } from "./plugin-tool-ids.js";
import { TurnCollaborationModeSchema, type TaskInput, type TurnCollaborationMode, type TurnFollowUp } from "./task-input.js";
import type { DagFailure, DagExecutionPlan, DagNodeStatus } from "./dag.js";
import { TaskModelChoiceSchema, type ReasoningEffort, type TaskModelChoice, type TaskModelOption } from "./model-pool.js";
import type { RemoteRowsChangedEvent, RemoteStreamGapEvent } from "./remote-sync.js";
import type { GroupCommandKind } from "./group-command.js";
import type { GroupPlanSnapshot, GroupPlanState, GroupReviewVerdict } from "./group-plan.js";
import type { GroupBoardProposal, GroupMessageIntent } from "./group-discussion.js";
import { ArtifactDeliveryModeSchema, SandboxModeSchema } from "./settings.js";
import { GIT_COLLAB_READ_METHODS, GIT_COLLAB_RPC_METHODS, GIT_COLLAB_WRITE_METHODS } from "./git-collab.js";
import type { GitTurnOutcome } from "./git-command.js";

/** Safe host-side reason for a non-passed check; never includes raw stdout, arguments or paths. */
export type TaskCheckReason =
  | "command_failed"
  | "timeout"
  | "command_not_found"
  | "permission_denied"
  | "rejected"
  | "cancelled"
  | "killed"
  | "execution_error"
  | "missing_exit_code"
  | "snapshot_limit"
  | "snapshot_race"
  | "snapshot_failed"
  | "files_changed"
  | "still_running";

/** Captured by the host, never derived from assistant prose or raw stdout. */
export interface TaskCheckReceipt {
  key: string;
  runner: string;
  /** Only recognized local tool or package script names. Omits paths, flags and shell data. */
  checkLabel?: string;
  status: "passed" | "failed" | "pending" | "blocked" | "stale";
  reason?: TaskCheckReason;
  /** Historical only. A current pass retired a prior revision, a retry or an earlier execution block. Never counts as a pass. */
  superseded?: boolean;
  /** Check exited 0 with no subsequent workspace mutation, while host snapshot could not hash the directory. */
  unhashedPass?: boolean;
  exitCode?: number;
  digest?: string;
  jobId?: string;
}

/** Safe projection of the attempt's file operations. Never contains paths, file contents or approvals. */
export const FileDeliverySchema = z.object({
  outcome: z.enum(["satisfied", "blocked", "failed", "partial", "uncertain"]),
  reason: z.enum(["policy_denied", "user_rejected", "read_only", "permission_changed", "out_of_scope",
    "conflict", "write_failed", "write_unknown", "missing_input", "missing_output", "check_failed",
    "approval_expired", "review_denied"]).optional(),
  applied: z.number().int().nonnegative(),
  required: z.number().int().nonnegative(),
  missing: z.number().int().nonnegative(),
  /** Only set after observing the checkout at settlement. */
  dirty: z.boolean().optional()
}).refine(result => result.missing <= result.required);
export type FileDelivery = z.infer<typeof FileDeliverySchema>;

/** Task-local progress and references only. Excludes prompts, tool output, commands and permissions. */
export interface TaskCheckpoint {
  taskId: string;
  attemptId: string;
  round: number;
  status: TaskSummary["status"];
  updatedAt: number;
  total: number;
  completed: number;
  failed: number;
  verified: number;
  possibleChanges: boolean;
  /** Host-observed workspace file writes. Missing means no proof, not no changes. */
  appliedFileWrites?: number;
  files?: FileDelivery;
  totalChecks: number;
  passedChecks: number;
  /** Non-superseded checks blocked by environment/approval/snapshot limits rather than code failures. */
  unverifiedChecks?: number;
  delivery?: "task_branch" | "workspace" | "draft" | "applied";
  baseRef?: string;
  commitSha?: string;
  operationId?: string;
  ownerBotId?: string;
  gitHubCheck?: import("./bots.js").GitHubCheckSource;
}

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

export const BotReviewAttemptIdSchema = z.string().min(1).max(160).regex(/^\S+$/);
export const TaskBotReviewParamsSchema = z.object({
  taskId: z.string().min(1).max(160).regex(/^\S+$/),
  attemptId: BotReviewAttemptIdSchema,
  decision: z.enum(["accepted", "returned"])
}).strict();
export type TaskBotReviewParams = z.infer<typeof TaskBotReviewParamsSchema>;

export const DelegatedTaskReadParamsSchema = z.object({
  taskId: z.string().min(1).max(160).regex(/^\S+$/u),
  boardTaskId: z.string().min(1).max(160).regex(/^\S+$/u),
  beforeSeq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().positive().max(50).optional()
}).strict();
export type DelegatedTaskReadParams = z.infer<typeof DelegatedTaskReadParamsSchema>;

export const DelegatedTaskStopParamsSchema = DelegatedTaskReadParamsSchema
  .pick({ taskId: true, boardTaskId: true }).extend({ attemptId: BotReviewAttemptIdSchema }).strict();
export type DelegatedTaskStopParams = z.infer<typeof DelegatedTaskStopParamsSchema>;
export type DelegatedTaskStopResult = { status: "requested" | "already_requested" | "not_active" };

export const DelegatedTaskSteerParamsSchema = DelegatedTaskStopParamsSchema.extend({
  requestId: z.string().uuid(),
  text: z.string().trim().min(1).max(600)
}).strict();
export type DelegatedTaskSteerParams = z.infer<typeof DelegatedTaskSteerParamsSchema>;
export type DelegatedTaskSteerResult = { status: "queued" | "duplicate" | "not_active" | "queue_full" };

/** A revision can only change an instruction. Execution identity, dependencies,
 * write scope and approvals belong to the live host. */
export const WorkflowRevisionParamsSchema = z.object({
  taskId: z.string().min(1).max(160).regex(/^\S+$/u),
  attemptId: BotReviewAttemptIdSchema,
  round: z.number().int().positive().safe(),
  nodeId: z.string().min(1).max(160).regex(/^[a-zA-Z0-9_-]+$/u),
  expectedRevision: z.number().int().nonnegative().safe(),
  instruction: z.string().trim().min(1).max(4000)
}).strict();
export type WorkflowRevisionParams = z.infer<typeof WorkflowRevisionParamsSchema>;
export interface WorkflowRevision {
  revision: number;
  instruction: string;
  state: "queued" | "applied" | "missed";
}

const WorkflowTargetSchema = WorkflowRevisionParamsSchema.pick({
  taskId: true, attemptId: true, round: true
}).extend({ expectedVersion: z.number().int().nonnegative().safe() });

/** Controls are bound to a live attempt. Older windows cannot resume a newer pause
 * or retry a step that has already been tried again, even with the same text. */
export const WorkflowControlParamsSchema = z.discriminatedUnion("action", [
  WorkflowTargetSchema.extend({ action: z.literal("pause") }).strict(),
  WorkflowTargetSchema.extend({ action: z.literal("resume") }).strict(),
  WorkflowTargetSchema.extend({ action: z.literal("finish") }).strict(),
  WorkflowTargetSchema.extend({
    action: z.enum(["skip", "unskip"]),
    nodeId: WorkflowRevisionParamsSchema.shape.nodeId,
    expectedRevision: WorkflowRevisionParamsSchema.shape.expectedRevision
  }).strict(),
  WorkflowTargetSchema.extend({
    action: z.literal("retry"),
    nodeId: WorkflowRevisionParamsSchema.shape.nodeId,
    expectedRevision: WorkflowRevisionParamsSchema.shape.expectedRevision,
    instruction: WorkflowRevisionParamsSchema.shape.instruction.optional()
  }).strict()
]);
export type WorkflowControlParams = z.infer<typeof WorkflowControlParamsSchema>;
export const WorkflowSuggestionParamsSchema = WorkflowTargetSchema.extend({
  nodeId: WorkflowRevisionParamsSchema.shape.nodeId,
  expectedRevision: WorkflowRevisionParamsSchema.shape.expectedRevision
}).strict();
export type WorkflowSuggestionParams = z.infer<typeof WorkflowSuggestionParamsSchema>;
/** Plain text for review. A suggestion carries no authority to revise or retry. */
export const WorkflowSuggestionSchema = z.object({ guidance: z.string().trim().min(1).max(600) }).strict();
export type WorkflowSuggestion = z.infer<typeof WorkflowSuggestionSchema>;
export interface WorkflowControlState {
  version: number;
  paused: boolean;
  retryable: string[];
  /** Present on project workflows. Entries are intentions until the scheduler reaches each step. */
  scheduledSkips?: string[];
  closed?: boolean;
}
export interface WorkflowRetry {
  nodeId: string;
  attempt: number;
  change?: WorkflowRevision;
}

export interface DelegatedTaskEvent {
  seq: number;
  createdAt: number;
  kind: "published" | "claimed" | "started" | "progress" | "stop_requested" | "steer_queued" | "steer_delivered" | "steer_dropped" | "finished";
  requestId?: string;
  text?: string;
  phase?: string;
  percent?: number;
  status?: "completed" | "failed" | "cancelled";
}

/** Read-only projection of a temporary worker's saved public activity, not a model transcript. */
export interface DelegatedTaskDetail {
  taskId: string;
  boardTaskId: string;
  attemptId: string | null;
  round: number | null;
  title: string | null;
  status: "open" | "claimed" | "running" | "stopping" | "completed" | "failed" | "cancelled" | "interrupted" | "unknown";
  canStop?: boolean;
  canSteer?: boolean;
  agentId: string | null;
  agentName: string | null;
  events: DelegatedTaskEvent[];
  nextBeforeSeq: number | null;
  historyIncomplete: boolean;
}

/** A desktop approval applies to a single thread, never to its whole project or group. */
export type ApprovalConversation = { kind: "task" | "chat" | "groupThread"; id: string };

/**
 * Git 协同（RFC-001）新增 RPC 方法名清单（阶段 0 登记）。
 * 注意：`RpcRequestSchema.method` 枚举在阶段 1 挂载路由时一并加入——传输层与
 * `registry.test.ts` 要求「公开方法表 == 已注册路由」，提前加入会让旧测试变红。
 */
export const GIT_COLLAB_METHOD_NAMES: readonly string[] = [
  ...GIT_COLLAB_READ_METHODS,
  ...GIT_COLLAB_WRITE_METHODS,
  GIT_COLLAB_RPC_METHODS.reconcile,
  GIT_COLLAB_RPC_METHODS.approvalCancel
];

export const RpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: z.enum([
    "task.start",
    "task.cancel",
    "task.list",
    "task.get",
    "task.events",
    "task.delegation.read",
    "task.delegation.stop",
    "task.delegation.steer",
    "task.workflow.revise",
    "task.workflow.control",
    "task.workflow.suggest",
    "task.reviewBotResult",
    "task.artifacts",
    "task.followUp",
    "task.editTurn",
    "task.enqueue",
    "task.claim",
    "task.release",
    "task.renewLease",
    "queue.distributed.enqueue",
    "queue.distributed.list",
    "queue.distributed.claim",
    "queue.distributed.release",
    "queue.distributed.cancel",
    "queue.distributed.status",
    "remote.offlineQueue.drain",
    "task.archive",
    "task.unarchive",
    "task.rename",
    "task.recallTurn",
    "task.setPlanApproval",
    "task.followUp.list",
    "task.followUp.update",
    "task.followUp.delete",
    "task.followUp.prioritize",
    "task.followUp.sendNow",
    "worktree.diff",
    "worktree.fileDiff",
    "worktree.apply",
    "worktree.commit",
    "worktree.discard",
    "worktree.list",
    "worktree.prune",
    "job.list",
    "job.output",
    "job.kill",
    "terminal.create",
    "terminal.input",
    "terminal.resize",
    "terminal.close",
    "terminal.list",
    "terminal.attach",
    "terminal.detach",
    "terminal.claimInput",
    "terminal.releaseInput",
    "git.status",
    "git.reviewTargets",
    "git.changes",
    "git.fileDiff",
    "git.diff",
    "git.stage",
    "git.unstage",
    "git.discard",
    "git.commitMessage",
    "git.commit",
    "git.push",
    "git.prDraft",
    "git.prStatus",
    "git.prCreate",
    "approval.resolve",
    "approval.list",
    "approval.getConversation",
    "approval.revokeConversation",
    "experts.list",
    "experts.get",
    "experts.save",
    "experts.delete",
    "experts.setEnabled",
    "experts.duplicate",
    "experts.resetBuiltin",
    "experts.export",
    "experts.import",
    "experts.route",
    "platform.status",
    "platform.configure",
    "platform.forget",
    "platform.connectKey",
    "platform.rename",
    "platform.begin",
    "platform.complete",
    "platform.refresh",
    "platform.logout",
    "models.snapshot",
    "models.addPersonal",
    "models.updatePersonal",
    "models.addEndpoint",
    "models.toggleEndpoint",
    "models.deleteEndpoint",
    "models.probeEndpoint",
    "models.createLogicalModel",
    "models.deleteLogicalModel",
    "models.fetchRemoteModels",
    "local.scanAgents",
    "local.importAgent",
    "local.unimportAgent",
    "agent.invoke",
    "agent.runs",
    "agent.cancel",
    "agent.retry",
    "chat.send",
    "chat.editMessage",
    "chat.cancel",
    "chat.sessions",
    "chat.history",
    "chat.renameSession",
    "chat.deleteSession",
    "chat.recallMessage",
    "chat.archiveSession",
    "chat.restoreSession",
    "project.add",
    "project.remove",
    "project.list",
    "project.guidance.get",
    "project.guidance.update",
    "project.activity",
    "project.conversations.export",
    "project.conversations.preview",
    "project.conversations.import",
    "project.conversations.list",
    "project.conversations.read",
    "project.conversations.delete",
    "attachment.upload",
    "attachment.get",
    "plugin.list",
    "plugin.install",
    "plugin.uninstall",
    "plugin.toggle",
    "pluginV2.scan",
    "pluginV2.cancelScan",
    "pluginV2.list",
    "pluginV2.get",
    "pluginV2.install",
    "pluginV2.uninstall",
    "pluginV2.setEnabled",
    "pluginV2.trustProject",
    "pluginV2.setPriority",
    "pluginV2.setSkillPinned",
    "pluginV2.setPermissions",
    "pluginV2.approvePermissions",
    "pluginV2.restart",
    "pluginV2.config.get",
    "pluginV2.config.save",
    "pluginV2.diagnostics",
    "pluginV2.diagnostics.export",
    "pluginV2.audit.list",
    "pluginV2.registry.search",
    "pluginV2.resolve",
    "pluginV2.panel.open",
    "pluginV2.panel.message",
    "pluginV2.panel.close",
    "pluginV2.provider.register",
    "pluginV2.provider.setEnabled",
    "skills.list",
    "skills.read",
    "memory.thread.get",
    "memory.thread.update",
    "memory.list",
    "memory.add",
    "memory.update",
    "memory.delete",
    "memory.candidates.list",
    "memory.candidates.approve",
    "memory.candidates.reject",
    "memory.v2.list",
    "memory.v2.get",
    "memory.v2.search",
    "memory.v2.sources",
    "memory.v2.review",
    "memory.v2.resolveConflict",
    "memory.v2.policy",
    "memory.v2.create",
    "memory.v2.update",
    "memory.v2.setStatus",
    "memory.v2.delete",
    "memory.v2.clear",
    "memory.v2.usage",
    "memory.v2.usageClear",
    "memory.v2.indexStatus",
    "memory.v2.rebuildIndex",
    "memory.summaries.get",
    "memory.summaries.set",
    "memory.summaries.run",
    "bot.create",
    "bot.update",
    "bot.delete",
    "bot.list",
    "bot.syncStatus",
    "bot.syncNow",
    "bot.bindAccount",
    "bot.get",
    "bot.templates",
    "bot.export",
    "bot.import",
    "bot.skills.list",
    "bot.skills.save",
    "bot.skills.delete",
    "bot.mcp.list",
    "bot.mcp.save",
    "bot.mcp.delete",
    "bot.mcp.bind",
    "bot.mcp.resolve",
    "bot.mcp.connectorResolve",
    "bot.mcp.inspect",
    "user.mcp.list",
    "user.mcp.save",
    "user.mcp.delete",
    "user.mcp.inspect",
    "user.mcp.connect",
    "mcp.probe",
    "mcp.import.parse",
    "mcp.import.commit",
    "mcp.external.discover",
    "mcp.external.import",
    "mcp.registry.search",
    "mcp.grants.list",
    "mcp.grants.revoke",
    "mcp.auth.status",
    "mcp.auth.save",
    "mcp.auth.clear",
    "mcp.auth.accounts",
    "mcp.auth.saveAccount",
    "mcp.auth.selectAccount",
    "mcp.auth.removeAccount",
    "mcp.auth.deviceStart",
    "mcp.auth.autoDetect",
    "bot.chats.list",
    "bot.chats.create",
    "bot.connectors.list",
    "bot.connectors.save",
    "bot.connectors.delete",
    "bot.connectors.test",
    "bot.connectors.reply",
    "host.list",
    "host.register",
    "host.remove",
    "host.resolvePlacement",
    "bot.memory.topics",
    "bot.memory.topic.get",
    "bot.memory.topic.save",
    "bot.memory.topic.delete",
    "bot.memory.append",
    "bot.files.get",
    "bot.files.save",
    "bot.task.create",
    "bot.automation.list",
    "bot.automation.create",
    "bot.automation.update",
    "bot.automation.delete",
    "bot.automation.runNow",
    "bot.webhook.rotate",
    "bot.webhook.secret",
    "bot.run.list",
    "bot.run.get",
    "bot.run.cancel",
    "bot.run.retry",
    "bot.run.review",
    "bot.reminder.claim",
    "bot.reminder.confirm",
    "bot.reminder.finish",
    "group.create",
    "group.rename",
    "group.updateProjects",
    "group.updateIsolation",
    "group.delete",
    "group.list",
    "group.thread.list",
    "group.thread.create",
    "group.thread.rename",
    "group.thread.delete",
    "group.addMember",
    "group.removeMember",
    "group.send",
    "group.changeMessage",
    "group.share",
    "group.messages",
    "group.handoff.read",
    "group.handoff.edit",
    "group.soul.get",
    "group.soul.save",
    "group.gate.list",
    "group.gate.resolve",
    "group.members",
    "group.botChat.open",
    "group.board.list",
    "group.board.create",
    "group.board.review",
    "group.board.cancel",
    "group.board.delete",
    "worker.list",
    "worker.show",
    "worker.read",
    "worker.wait",
    "worker.instruct",
    "worker.override",
    "worker.interrupt",
    "worker.stop",
    "worker.abandon",
    "worker.release",
    "worker.keepOpen",
    "worker.audit",
    "mailbox.send",
    "mailbox.check",
    "mailbox.reply",
    "mailbox.requestShow",
    // 跨任务 Run/Task DAG 与外部 CLI 运行时
    "run.create",
    "run.list",
    "run.taskCreate",
    "run.taskList",
    "run.taskUpdate",
    "worker.start",
    "fs.list",
    "fs.read",
    "fs.readBatch",
    "fs.write",
    "fs.create",
    "fs.rename",
    "fs.delete",
    "fs.openExternal",
    "fs.listOpeners",
    "account.overview",
    "usage.stats",
    "system.ping",
    "system.diagnostics",
    "voice.transcribe",
    "computer.resolve",
    "computer.frontApp",
    "computer.listApps",
    "computer.testScreenshot",
    "computer.permissions",
    "computer.remoteScreenshot",
    "computer.remoteClick",
    "computer.remoteType",
    "computer.remoteKeys",
    "computer.remoteScroll",
    "computer.sessionStart",
    "computer.sessionStatus",
    "computer.sessionStop",
    "computer.streamStart",
    "computer.streamStop",
    "system.selfcheck",
    "history.syncStatus",
    "history.syncNow",
    "migration.preview",
    "migration.apply",
    "migration.deviceResult",
    "migration.undo",
    "migration.receipts",
    "migration.review",
    "migration.dismiss",
    "remote.status",
    "remote.pair",
    "remote.revoke",
    "remote.subscribe",
    "remote.ack",
    "remote.unsubscribe",
    "notifications.registerPush",
    "notifications.unregisterPush",
    "settings.get",
    "settings.update",
    "settings.reset",
    "settings.export",
    "cloud.session",
    "cloud.status",
    "cloud.history",
    "cloud.billing",
    "update.watch",
    "update.unwatch",
    "auth.status",
    "auth.setup",
    "auth.login",
    "auth.logout",
    "auth.verify"
  ]),
  params: z.record(z.unknown()).optional()
});

export type RpcRequest = z.infer<typeof RpcRequestSchema>;

/**
 * task.start 入参。task.enqueue 复用工作目录相关字段。
 * 未选项目时使用独立任务目录。所有项目默认 local（直连原目录，外部编辑器实时可见），显式传 worktree 时使用 Git 工作树隔离。
 * extraRoots 总是直接访问原目录，不能与隔离的主项目重叠。
 */
export const TaskStartParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128).optional(),
    prompt: z.string().default(""),
    workspace: z.string().optional(),
    extraRoots: z.array(z.string()).optional(),
    /** 工作树模式下，调用方已确认附加目录会直接访问原件。 */
    allowLocalExtraRoots: z.boolean().optional(),
    expertId: z.string().optional(),
    /** 通过 @ 召唤的 Bot ID（可选，指定后按该 Bot 的人设/记忆/技能执行任务） */
    botId: z.string().min(1).optional(),
    /** 通过 / 召唤的本机 Skill ID 或名称列表（可选，按需注入对应 SKILL.md 规范） */
    skillIds: z.array(z.string().min(1)).max(12).optional(),
    preferredModelId: z.string().optional(),
    strict: z.boolean().optional(),
    modelChoice: TaskModelChoiceSchema.optional(),
    isolation: z.enum(["local", "worktree"]).optional(),
    /** 单任务产物交付方式（可选）：覆盖全局设置，workspace = 写入项目目录，session = 仅会话暂存 */
    artifactDeliveryMode: ArtifactDeliveryModeSchema.optional(),
    attachmentIds: z.array(z.string()).optional(),
    /** 仅对显式开启的任务生效：DAG 生成后等待人工批准计划再执行 */
    requirePlanApproval: z.boolean().optional(),
    /** Generate actionable steps without requiring a separate plan approval. */
    autoWorkflow: z.boolean().optional(),
    /** 显式协作模式（对齐 Codex Collaboration Mode）：auto / plan / clarify / execute */
    turnMode: TurnCollaborationModeSchema.optional(),
    /** 单任务权限档位（可选）：只能在桌面端当前全局档位基础上收紧，不能提升。 */
    sandboxMode: SandboxModeSchema.optional()
  })
  .passthrough();

export type { TurnCollaborationMode };

/** 任务执行隔离模式：local = 直接在项目目录执行；worktree = Git worktree 隔离分支执行 */
export type TaskIsolation = "local" | "worktree";

/** worktree 生命周期状态（tasks.worktree_state） */
export type WorktreeState = "active" | "applied" | "discarded";

/** worktree.diff 返回：工作树相对基线提交的完整 Diff（含未提交变更） */
export interface WorktreeDiffResult {
  taskId: string;
  branch: string;
  baseRef: string;
  worktreePath: string;
  state: WorktreeState;
  changedFiles: number;
  diffStat: string;
  /** 旧客户端使用的整段 patch；新 UI 优先使用 files + worktree.fileDiff */
  diff: string;
  files?: import("./git.js").GitFileChange[];
  totalAdditions?: number;
  totalDeletions?: number;
}

export interface ModelRetryEvent {
  phase: "request" | "stream" | "structure";
  attempt: number;
  limit: number;
  delayMs: number;
  reason: string;
}

export type DaemonEvent = (
  | { type: "agent.run.updated"; run: NamedAgentRun }
  | {
      type: "dag.plan_created";
      taskId: string;
      plan: DagExecutionPlan;
      source?: "agent" | "direct" | "fallback";
    }
  | {
      type: "dag.workflow_ready";
      taskId: string;
      attemptId: string;
      round: number;
      control?: WorkflowControlState;
    }
  | {
      type: "dag.workflow_state";
      taskId: string;
      attemptId: string;
      round: number;
      control: WorkflowControlState;
      retry?: WorkflowRetry;
    }
  | {
      type: "dag.node_revised";
      taskId: string;
      attemptId: string;
      nodeId: string;
      round: number;
      change: WorkflowRevision;
    }
  | {
      type: "dag.node_update";
      taskId: string;
      nodeId: string;
      expertId: string;
      title?: string;
      status: DagNodeStatus;
      failure?: DagFailure;
      skipped?: boolean;
      skippedByUser?: boolean;
      /** Execution failed, and the scheduler will not wait for a retry decision. */
      autoSkipped?: boolean;
      recovery?: { kind: "repair" | "retest"; forNode: string; dependsOn: string[]; instruction?: string };
      phase?: string;
      toolCallId?: string;
      toolStatus?: "completed" | "failed";
      outputChunk?: string;
      chunkKind?: "text" | "status";
      timestamp?: number;
      modelRetry?: ModelRetryEvent;
      contextCompacting?: boolean;
      /** Replace text from an interrupted model step, preserving prior steps and tool activity. */
      textCorrection?: { removeChars: number; text: string };
    }
  | {
      /** 临时多 Agent 协同：动态创建个性化子 Agent（一主多子 / 多主多子） */
      type: "ephemeral.agent_created";
      taskId: string;
      agentId: string;
      collaboratorId?: string;
      name: string;
      role: "lead" | "worker";
      parentAgentId: string;
      capabilities: string[];
      depth: number;
    }
  | {
      /** 临时多 Agent 协同：向任务板发布子任务 */
      type: "ephemeral.task_published";
      taskId: string;
      boardTaskId: string;
      title: string;
      publisherAgentId: string;
      assigneeAgentId?: string;
      dependsOn: string[];
    }
  | {
      /** 临时多 Agent 协同：空闲子 Agent 认领任务 */
      type: "ephemeral.task_claimed";
      taskId: string;
      boardTaskId: string;
      agentId: string;
      agentName: string;
    }
  | {
      /** 取得并发名额后才进入实际执行。 */
      type: "ephemeral.task_started";
      taskId: string;
      boardTaskId: string;
      agentId: string;
      agentName: string;
      timestamp: number;
    }
  | {
      /** 临时多 Agent 协同：子 Agent 阶段性汇报工作进度 */
      type: "ephemeral.progress";
      taskId: string;
      boardTaskId: string;
      agentId: string;
      agentName: string;
      phase: string;
      summary: string;
      percent?: number;
      timestamp?: number;
    }
  | {
      /** User requested stop; the claim can still be draining. */
      type: "ephemeral.task_stop_requested";
      taskId: string;
      boardTaskId: string;
      attemptId?: string;
      round?: number;
    }
  | {
      /** Metadata only; instruction content belongs to the live claim. */
      type: "ephemeral.task_steer_queued" | "ephemeral.task_steer_delivered" | "ephemeral.task_steer_dropped";
      taskId: string;
      boardTaskId: string;
      requestId: string;
      attemptId?: string;
      round?: number;
    }
  | {
      /** 临时多 Agent 协同：子任务完成、失败或取消 */
      type: "ephemeral.task_finished";
      taskId: string;
      boardTaskId: string;
      agentId: string;
      agentName: string;
      status: "completed" | "failed" | "cancelled";
      outputSummary?: string;
      error?: string;
    }
  | {
      /** 临时多 Agent 协同：销毁单个临时 Agent */
      type: "ephemeral.agent_destroyed";
      taskId: string;
      agentId: string;
      name: string;
      reason: string;
    }
  | {
      /** 临时多 Agent 协同：对话/任务结束后自动批量销毁全部临时 Agent */
      type: "ephemeral.swarm_destroyed";
      taskId: string;
      destroyedCount: number;
      reason: string;
    }
  | { type: "plugin.notification"; taskId: string; pluginId: string; message: string }
  | {
      /** 插件/MCP 动态工具的受控调用轨迹；参数与结果已脱敏、截断并进入任务回放。 */
      type: "plugin.tool";
      taskId: string;
      round?: number;
      attemptId?: string;
      nodeId?: string;
      toolCallId?: string;
      pluginId: string;
      serverName?: string;
      toolName: string;
      phase: "started" | "completed" | "failed" | "denied";
      args?: unknown;
      result?: unknown;
      error?: string;
      durationMs?: number;
      seq?: number;
    }
  | {
      type: "task.enqueued";
      taskId: string;
      prompt: string;
      priority: number;
      /** auto = 空闲槽位自动派发；manual = 仅等待 worker 显式认领 */
      claimMode: "auto" | "manual";
      parentTaskId?: string;
    }
  | {
      type: "task.claimed";
      taskId: string;
      workerId: string;
      leaseEpoch?: number;
      leaseExpiresAt?: number;
    }
  | {
      type: "task.lease_renewed";
      taskId: string;
      workerId: string;
      leaseEpoch: number;
      leaseExpiresAt: number;
    }
  | {
      type: "task.lease_expired";
      taskId: string;
      previousWorkerId: string | null;
      leaseEpoch: number;
    }
  | {
      type: "task.released";
      taskId: string;
      reason: string;
    }
  | {
      type: "task.queued";
      taskId: string;
      /** 前方还有多少个任务在等待执行槽位 */
      position: number;
    }
  | {
      type: "task.started";
      taskId: string;
      round?: number;
      attemptId?: string;
    }
  | {
      type: "task.model_selected";
      taskId: string;
      round: number;
      modelName: string;
      modelSource?: TaskModelOption["source"];
      modelId?: string;
    }
  | {
      /**
       * 本轮唯一的用户可见最终答案（干净 Markdown，已剔除节点 ID / step 序号 / 事件类型 / 工具流水 / 过程旁白）。
       * 只在收口时下发一次；客户端应「替换」答案区域，不得追加到节点正文。
       * 老客户端忽略该事件即可，仍可按 dag.node_update 自行降级渲染。
       */
      type: "task.final_answer";
      taskId: string;
      /** With an attempt ID the text is available, but host checks may still change the verdict. */
      attemptId?: string;
      round?: number;
      status: "completed" | "failed" | "waiting_input";
      finalAnswer: string;
      /** 本阶段完成摘要与上下文相关的下一步问题/行动提示（Codex 式阶段引导）。 */
      followUp?: TurnFollowUp;
      /** 产出该答案的节点 ID：内部诊断字段，客户端不得展示。 */
      sourceNodeId?: string;
      timestamp: number;
    }
  | {
      /** Settled turn followed by a queued instruction. The task stays open. */
      type: "task.round_settled";
      taskId: string;
      round: number;
      attemptId: string;
      status: "completed" | "failed" | "cancelled" | "waiting_input" | "interrupted";
      finalAnswer?: string;
      /** Host-authored partial progress. Never set on a model proposal. */
      finalAnswerKind?: "failure_report";
      followUp?: TurnFollowUp;
      error?: string;
    }
  | {
      type: "task.finished";
      gitOutcome?: GitTurnOutcome;
      files?: FileDelivery;
      failure?: DagFailure;
      botReminder?: boolean;
      botReminderSilent?: boolean;
      taskId: string;
      round?: number;
      attemptId?: string;
      evidence?: "executor" | "user_review";
      checks?: TaskCheckReceipt[];
      checkpoint?: TaskCheckpoint;
      receiptSummary?: string;
      operationId?: string;
      delivery?: "task_branch" | "workspace" | "draft";
      commitSha?: string;
      /** The turn has stopped. waiting_input accepts a reply via task.followUp. */
      status: "completed" | "failed" | "cancelled" | "waiting_input" | "interrupted";
      reason?: "daemon-restart";
      /** 可直接展示的结算失败说明。 */
      error?: string;
      /**
       * 与本轮最终答案等价的权威副本（来自 task.final_answer，方便只回放终态事件的客户端）：
       * 干净 Markdown，不含内部编排元信息；多节点场景下只有一份答案，不是节点输出拼接。
       */
      finalAnswer?: string;
      /** Host-authored partial progress that can accompany a failed receipt. */
      finalAnswerKind?: "failure_report";
      /** 本阶段完成摘要与上下文相关的下一步问题/行动提示（可随历史事件回放）。 */
      followUp?: TurnFollowUp;
      input?: TaskInput;
    }
  | {
      type: "task.follow_up";
      taskId: string;
      prompt: string;
      round: number;
    }
  | {
      /** 某一轮被编辑覆盖：客户端应丢弃旧时间线并按 task.events 重新回放 */
      type: "task.turn_edited";
      taskId: string;
      round: number;
    }
  | {
      /** 已提交的撤回范围，客户端需重新读取可见时间线。 */
      type: "task.round_recalled";
      taskId: string;
      round: number;
      throughRound: number;
      timestamp: number;
    }
  | {
      /** 执行中追问进入排队（本轮结束后自动续跑） */
      type: "task.follow_up_queued";
      taskId: string;
      prompt: string;
      position: number;
      followUpId?: number;
    }
  | {
      /** 持久化追问队列发生编辑 / 删除 / 置顶（列表以 RPC 重新读取为准） */
      type: "task.follow_ups_changed";
      taskId: string;
      reason: "created" | "updated" | "deleted" | "prioritized" | "shifted" | "cleared" | "failed";
      followUpId?: number;
    }
  | {
      /** 计划已生成并等待人工决定；plan 与 dag.plan_created 一致 */
      type: "plan.review_required";
      botReminder?: boolean;
      botReminderSilent?: boolean;
      taskId: string;
      approvalId: string;
      round: number;
      plan: import("./dag.js").DagExecutionPlan;
    }
  | {
      type: "plan.review_expired";
      taskId: string;
      approvalId: string;
      actionType: "plan.review";
      reason: "daemon-restart";
      round?: number;
    }
  | {
      type: "plan.review_resolved";
      taskId: string;
      approvalId: string;
      approved: boolean;
      feedback?: string;
      round: number;
    }
  | {
      type: "worktree.created";
      taskId: string;
      worktreePath: string;
      branch: string;
      baseRef: string;
    }
  | {
      type: "worktree.committed";
      taskId: string;
      attemptId?: string;
      operationId?: string;
      round?: number;
      commitSha?: string;
      branch: string;
      changedFiles: number;
      diffStat: string;
      hasChanges: boolean;
    }
  | {
      type: "worktree.applied";
      taskId: string;
      round?: number;
      operationId?: string;
      strategy?: "squash" | "merge" | "rebase";
      targetHead?: string;
      branch: string;
      changedFiles: number;
    }
  | {
      type: "worktree.discarded";
      taskId: string;
      branch: string;
    }
  | {
      type: "job.started";
      taskId: string;
      jobId: string;
      command: string;
    }
  | {
      type: "job.finished";
      taskId: string;
      jobId: string;
      status: "completed" | "failed" | "killed" | "exited" | "interrupted";
      exitCode: number | null;
    }
  | {
      type: "approval.expired";
      taskId: string;
      approvalId: string;
      actionType: string;
      reason: "daemon-restart" | "turn-rewritten" | "plan-expired";
    }
  | {
      type: "approval.required";
      /** Only a live, locally initiated workspace operation can offer this choice. */
      canAlwaysAllow?: true;
      /** UI hint only. The daemon rechecks the live attempt before resuming it. */
      canResumeWithFullAccess?: true;
      botReminder?: boolean;
      botReminderSilent?: boolean;
      approvalId: string;
      taskId: string;
      riskLevel: "medium" | "high";
      actionType:
        | "pty.execCommand"
        | "fs.writeFile"
        | "plan.review"
        | ComputerActionType
        | "computer.session"
        /** 向 worker 的 PTY 注入按键 / bracketed paste（cli 运行时的改写路径） */
        | "terminal.input"
        /** Manual confirmation of a particular external CLI result, never auto-approved. */
        | "terminal.complete"
        /** MCP/插件工具调用：payload.pluginId/toolName/args 提供摘要，不伪装成 shell 或文件写入。 */
        | "mcp.tool";
      summary: string;
      payload: { command?: string; filePath?: string; rootPath?: string; externalOutput?: true; outputBytes?: number; escalated?: true; justification?: string; serverName?: string; toolName?: string; readOnlyMcp?: boolean; unifiedDiff?: string; plan?: DagExecutionPlan; round?: number; workerId?: string; instructionId?: number; branch?: string; parent?: string; tree?: string };
    }
  | {
      type: "mcp.oauth.device_code";
      serverName: string;
      endpoint: string;
      userCode: string;
      verificationUri: string;
      verificationUriComplete?: string;
      expiresIn: number;
    }
  | {
      type: "approval.conversationChanged";
    }
  | {
      type: "approval.review_started";
      taskId: string;
      approvalId: string;
      round: number;
      reviewer: "codex-guardian";
      reviewedPath: string;
      reviewStatus: "inProgress";
    }
  | {
      /** 审批已出结论：人工决策，或被审批策略自动放行 / 超时拒绝（auto = 非人工） */
      type: "approval.resolved";
      approvalId: string;
      taskId: string;
      approved: boolean;
      auto?: boolean;
      reviewer?: "local-rules" | "codex-guardian";
      reviewedPath?: string;
      reviewStatus?: Exclude<GuardianApprovalReviewStatus, "inProgress">;
      reason?: string;
      /** 人工拒绝时填写的审阅意见（随事件持久化，供下一轮续跑上下文使用） */
      feedback?: string;
      resolvedBy?: string;
    }
  | {
      type: "pty.stdout";
      taskId: string;
      sandboxId?: string;
      toolCallId?: string;
      chunk: string;
    }
  | {
      type: "chat.retry";
      chatId: string;
      sessionId?: string;
      requestId?: string;
      attempt: number;
      waitMs: number;
    }
  | {
      type: "chat.thinking";
      chatId: string;
      sessionId?: string;
      requestId?: string;
      active: boolean;
    }
  | {
      type: "chat.compaction";
      chatId: string;
      sessionId?: string;
      requestId?: string;
      active: boolean;
    }
  | {
      type: "chat.delta";
      chatId: string;
      sessionId?: string;
      requestId?: string;
      delta: string;
    }
  | {
      type: "chat.done";
      gitOutcome?: GitTurnOutcome;
      messageId?: number;
      committedTurn?: { user: ChatMessageView; assistant: ChatMessageView | null };
      timing?: Record<string, number>;
      artifacts?: AttachmentInfo[];
      chatId: string;
      sessionId?: string;
      requestId?: string;
      cancelled?: boolean;
      logicalModelId: string;
      endpointId: string;
      /** 实际使用的模型与用户所选不一致时，说明发生了自动降级 */
      fellBack: boolean;
      usage?: { inputTokens: number; outputTokens: number };
    }
  | {
      type: "chat.error";
      messageId?: number;
      committedTurn?: { user: ChatMessageView; assistant: ChatMessageView | null };
      timing?: Record<string, number>;
      chatId: string;
      sessionId?: string;
      requestId?: string;
      message: string;
    }
  | {
      type: "chat.session.updated";
      requestId?: string;
      botId: string;
      sessionId: string;
    }
  | {
      type: "models.updated";
    }
  | {
      type: "experts.updated";
      expertId?: string;
    }
  | {
      type: "project.added";
      path: string;
      name: string;
    }
  | {
      type: "project.removed";
      path: string;
    }
  | {
      type: "browser.open_url";
      url: string;
      taskId?: string;
    }
  | {
      type: "plugin.installed";
      pluginId: string;
      name: string;
      expertIds: string[];
    }
  | {
      type: "plugin.uninstalled";
      pluginId: string;
      expertIds: string[];
    }
  | {
      /** 插件启用状态变化（设置页「插件」） */
      type: "plugin.toggled";
      pluginId: string;
      enabled: boolean;
    }
  | {
      /** 统一插件中心：扫描进度/结果或单个插件状态变化；详情通过 pluginV2.list/get 读取。 */
      type: "pluginV2.changed";
      pluginId?: string;
      scanId?: string;
      phase: "scan-started" | "scan-progress" | "scan-finished" | "runtime" | "registry";
      status?: "running" | "completed" | "canceled" | "error";
      message?: string;
    }
  | {
      type: "memory.updated";
    }
  | { type: "memory.thread_updated"; kind: ThreadMemoryTarget["kind"]; id: string }
  | { type: "task.artifact_created"; taskId: string; round?: number; artifact: AttachmentInfo }
  | {
      type: "task.vision_analyzed";
      taskId: string;
      /** 视觉模型对附件图片的分析摘要（已并入任务上下文） */
      summary: string;
      attachmentIds: string[];
    }
  | {
      type: "bot.updated";
      botId: string;
    }
  | { type: "bot.sync"; status: import("./cloud-bots.js").BotSyncStatus }
  | { type: "bot.accountChanged" }
  | {
      type: "bot.automation.updated";
      botId: string;
      automationId?: string;
    }
  | {
      type: "bot.run.updated";
      botId: string;
      runId: string;
      status: string;
      taskId?: string | null;
    }
  | {
      type: "group.updated";
      groupId: string;
    }
  | {
      type: "group.thread.updated";
      groupId: string;
      threadId?: string;
    }
  | {
      /** 讨论增量。summary 只包含公开摘要，thinking 仅表示推理阶段。 */
      type: "group.chat_stream";
      groupId: string;
      threadId?: string;
      botId: string;
      streamId: string;
      replyToId: number;
      phase: "start" | "compacting" | "ready" | "retry" | "thinking" | "summary" | "delta" | "done" | "error";
      modelId?: string;
      active?: boolean;
      attempt?: number;
      waitMs?: number;
      summary?: string;
      delta?: string;
      /** 服务端纠正先前草稿时替换正文，其余帧按顺序追加。 */
      replace?: boolean;
      message?: GroupMessageView;
      error?: string;
    }
  | {
      /** 群内新消息（用户发言 / Bot 进度 / 结果 / 审批卡片），已持久化 */
      type: "group.message";
      groupId: string;
      threadId?: string;
      message: GroupMessageView;
    }
  | {
      type: "group.messagesChanged";
      groupId: string;
      threadId?: string;
      messages: GroupMessageView[];
    }
  | {
      /** 群成员实时状态（驱动成员状态 pill，不持久化） */
      type: "group.member_status";
      groupId: string;
      threadId?: string;
      botId: string;
      taskId: string | null;
      status: GroupMemberState;
    }
  | {
      /** 群任务板条目变化（发布 / 认领 / 阶段性汇报 / 结算），已持久化 */
      type: "group.board.updated";
      groupId: string;
      task: GroupBoardTaskView;
    }
  | {
      /** 群内决策门创建或决断（对标 Orca gate-create / gate-resolve） */
      type: "group.gate.updated";
      groupId: string;
      gate: DecisionGateView;
    }
  | {
      /** 新 worker 建立（群聊派发 / worker.start） */
      type: "worker.created";
      worker: WorkerInfo;
    }
  | {
      /** worker 状态变化（不持久化；事实来源是任务状态 + 指令队列） */
      type: "worker.status";
      workerId: string;
      state: WorkerState;
      taskId: string | null;
      round: number;
    }
  | {
      /** 指令入队（追加或覆盖后的新指令） */
      type: "worker.instruction_queued";
      workerId: string;
      instruction: WorkerInstruction;
      position: number;
    }
  | {
      /** 指令开始执行（对应一个新的任务轮次） */
      type: "worker.instruction_started";
      workerId: string;
      instructionId: number;
      taskId: string;
      round: number;
    }
  | {
      /** 覆盖改写：排队中与执行中的指令被作废，原文只进审计 */
      type: "worker.instruction_overridden";
      workerId: string;
      instructionId: number;
      overriddenIds: number[];
      actor: string;
      reason?: string;
    }
  | {
      /** 指令回合结束 */
      type: "worker.instruction_finished";
      workerId: string;
      instructionId: number;
      status: "done" | "failed" | "cancelled";
      round: number;
    }
  | {
      /** worker 释放（队列清空且未 keepOpen，或显式 release / abandon） */
      type: "worker.released";
      workerId: string;
    }
  | {
      /** cli 运行时 PTY 输出增量（不持久化；屏幕帧读取走 worker.read --source screen） */
      type: "worker.output";
      workerId: string;
      data: string;
    }
  | {
      /** cli 运行时进程退出（未确认回合完成时上层按 unverifiable 处理，不自动恢复） */
      type: "worker.exit";
      workerId: string;
      exitCode: number | null;
    }
  | {
      /** 邮箱新消息（worker → 协调者 的 worker_done / question，或协调者回复） */
      type: "mailbox.message";
      message: MailboxMessage;
    }
  | {
      /** Run 状态变化（run.create / 全部任务结算 / 熔断） */
      type: "run.updated";
      runId: string;
      status: RunStatus;
    }
  | {
      /** Run 内任务状态跃迁（ready / dispatched / completed / failed / blocked） */
      type: "run.task_update";
      runId: string;
      runTaskId: string;
      status: RunTaskStatus;
      workerId?: string | null;
      note?: string | null;
    }
  | {
      /** 文件落盘通知（多窗口、编辑器、变更面板与预览画布实时刷新用） */
      type: "fs.changed";
      path: string;
      kind: "write" | "create" | "rename" | "delete";
      rootPath?: string;
      relativePath?: string;
      taskId?: string;
      source?: "user" | "agent" | "artifact";
    }
  | {
      /** 交互式终端输出（不持久化，仅广播给在线客户端） */
      type: "terminal.output";
      terminalId: string;
      data: string;
    }
  | {
      /** 交互式终端进程退出 */
      type: "terminal.exit";
      terminalId: string;
      exitCode: number;
    }
  | {
      /** 云端发布了新的桌面端版本（引擎代理 SSE 订阅后转发；只是敲门，签名清单仍由 Tauri updater 核对） */
      type: "cloud.update.available";
      version: string;
      publishedAt: number;
    }
  | {
      /** 桌面端更新推送连接状态；重连成功时 reconnect=true，桌面端据此补一次拉取 */
      type: "cloud.update.stream";
      state: "connected" | "disconnected";
      reconnect: boolean;
    }
  | RemoteRowsChangedEvent
  | RemoteStreamGapEvent
) & {
  /** 任务级事件由 daemon 持久化后附带的全局递增序号，客户端据此做断线续传去重 */
  seq?: number;
};

/** task.list 返回的任务摘要（共享队列字段供 Web 队列卡片 / CLI /queue 使用） */
export interface TaskSummary {
  id: string;
  /** Only populated for explicitly requested, in-scope Bot receipts. */
  botReview?: TaskBotReview;
  /** Local task.list opt-in. Echo this in task.followUp to claim just this returned result. */
  returnAttemptId?: string;
  prompt: string;
  /** 用户可改的展示标题；缺省/null 时使用 prompt */
  title?: string | null;
  /** 本任务是否在 DAG 计划生成后等待人工批准 */
  requirePlanApproval?: boolean;
  /** 主根（任务工作目录 / 终端 cwd / 工作树基准） */
  workspacePath: string;
  /** 附加根：各自独立 Git 仓库，直接访问原目录、无工作树隔离；缺省 = 单根 */
  extraRoots?: string[];
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted" | "waiting_input";
  priority: number;
  claimedBy: string | null;
  leaseExpiresAt?: number | null;
  leaseEpoch?: number;
  parentTaskId: string | null;
  claimMode: "auto" | "manual";
  expertId: string | null;
  modelChoice?: TaskModelChoice;
  /** Inherited Bot route for display. It is not a manual user choice. */
  pinnedModelId?: string;
  /** Group executor is closed. Existing return receipts take precedence. */
  workerReleased?: boolean;
  modelName?: string;
  modelSource?: TaskModelOption["source"];
  /** 归档时间（仅 task.list?archived=true 返回） */
  archivedAt?: number | null;
  createdAt: number;
  updatedAt: number;
  /** 最近一条持久化对话的时间，不受重命名、归档或任务状态变化影响。 */
  lastConversationAt?: number;
}

/** task.events 单条持久化记录 */
export interface TaskEventRecord {
  seq: number;
  taskId: string;
  event: DaemonEvent & { seq?: number };
  createdAt?: number;
}

/** Optional metadata is backwards-compatible with servers returning just events. */
export interface TaskEventsResult {
  events: TaskEventRecord[];
  checkpoint?: TaskCheckpoint;
  hasMore?: boolean;
  nextSinceSeq?: number;
  historyPruned?: boolean;
  snapshot?: { taskId: string; status: TaskSummary["status"]; round: number; headSeq: number };
  nextBeforeSeq?: number | null;
  firstSeq?: number | null;
  lastSeq?: number | null;
}

/** 运行中任务的持久化追问 */
export interface QueuedFollowUp {
  id: number;
  taskId: string;
  prompt: string;
  expertId?: string;
  attachmentIds: string[];
  modelChoice?: TaskModelChoice;
  createdAt: number;
}

export interface QueuedFollowUpListResult {
  items: QueuedFollowUp[];
}

export type ExternalAppId = "codex" | "claude-code" | "cursor" | "trae" | "agents";

export interface ExternalSkillItem {
  id: string;
  app: ExternalAppId;
  name: string;
  description: string;
  sourcePath: string;
  imported: boolean;
}

export interface ExternalSessionItem {
  tool: ExternalAppId;
  id: string;
  title: string;
  projectPath: string | null;
  messageCount: number;
  updatedAt: number;
  imported: boolean;
}

export interface ExternalProjectItem {
  path: string;
  name: string;
  imported: boolean;
}

export interface ExternalAppScan {
  app: ExternalAppId;
  name: string;
  detected: boolean;
  detail: string;
  skills: ExternalSkillItem[];
  sessions: ExternalSessionItem[];
  projects: ExternalProjectItem[];
}

export interface MigrationScanResult {
  apps: ExternalAppScan[];
  scannedAt: number;
}

export interface MigrationImportItem {
  app: ExternalAppId;
  skillIds?: string[];
  sessionIds?: string[];
  projectPaths?: string[];
  importAll?: boolean;
}

export interface MigrationImportResult {
  importedSkills: number;
  importedSessions: number;
  importedProjects: number;
  skipped: number;
  errors: string[];
}

export interface InstalledAppInfo {
  name: string;
  bundleId: string;
  running: boolean;
  path?: string;
}

/** 手机请求一张当前屏幕快照；必须先通过 computer.screenshot 人工审批 */
export interface RemoteScreenshotResult {
  /** data:image/jpeg;base64,...；只存在于密文 RPC 响应中 */
  dataUrl: string;
  width: number;
  height: number;
  /** 桌面逻辑坐标尺寸（点击映射基准） */
  logicalWidth: number;
  logicalHeight: number;
  frontApp: string;
  capturedAt: number;
}

export interface RemoteComputerActionResult {
  executed: true;
  frontApp: string;
  [key: string]: unknown;
}

export type RemoteComputerSessionMode = "view" | "control";

/** 会话级桌面授权状态（单次人工审批后在有效期内免逐次确认，可随时一键切断） */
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

/** 后台长命令 job 的对外视图（job.list / job.output RPC 与 job.* 事件共用） */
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

/** 注册的多文件夹项目（project.list / project.add） */
export interface ProjectInfo {
  path: string;
  name: string;
  createdAt: number;
}

/** Only metadata travels back to the local desktop. Never return file contents. */
export const ProjectGuidanceStatusSchema = z.object({
  projectPath: z.string().min(1),
  revision: z.string().min(1),
  enabled: z.boolean(),
  root: z.string().min(1).optional(),
  files: z.array(z.object({ path: z.string().min(1), bytes: z.number().int().nonnegative() })),
  issue: z.enum(["unsafe", "oversize", "sensitive", "encoding", "unavailable", "changed"]).optional()
});
export type ProjectGuidanceStatus = z.infer<typeof ProjectGuidanceStatusSchema>;

/** 本机上传附件或生成文件；字节通过 attachment.get 按需读取。 */
export interface AttachmentInfo {
  kind?: "image" | "document" | "artifact";
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt: number;
  /** 当产物直接写入项目目录时，提供真实落盘绝对路径与相对路径（供外部编辑器 / 预览面板直连） */
  workspacePath?: string;
  relativePath?: string;
  savedToWorkspace?: boolean;
}

/** 本机可用的外部编辑器 / 打开方式（fs.listOpeners） */
export interface ExternalOpenerInfo {
  id: string;
  name: string;
  app: string;
  kind: "editor" | "file-manager" | "terminal";
}

/** 已安装的专家技能包插件（plugin.list） */
export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  /** 插件提供的专家配置 id 列表 */
  expertIds: string[];
  /** 安装来源（本机文件夹 / zip 路径） */
  source: string;
  /** 是否启用：停用后其专家不参与路由 */
  enabled: boolean;
  createdAt: number;
}

export const ThreadMemoryTargetSchema = z.object({
  kind: z.enum(["task", "chat"]),
  id: z.string().min(1).max(160)
}).strict();

export const ThreadMemoryUpdateSchema = ThreadMemoryTargetSchema.extend({
  read: z.boolean().optional(),
  contribute: z.boolean().optional(),
  summarize: z.boolean().optional()
}).refine(input => input.read !== undefined || input.contribute !== undefined || input.summarize !== undefined, "至少设置一个记忆开关");

export type ThreadMemoryTarget = z.infer<typeof ThreadMemoryTargetSchema>;

export interface ThreadMemoryPolicy extends ThreadMemoryTarget {
  read: boolean;
  contributionMode: "candidate" | "explicit";
  contribute: boolean;
  effectiveRead: boolean;
  effectiveContribute: boolean;
  /** Present only on a project thread with attested, owner-local turns. Never implied by contribute. */
  summarize?: boolean;
  summaryProjectEnabled?: boolean;
}

export interface MemorySummaryStatus {
  projectPath: string;
  enabled: boolean;
  memoryEnabled: boolean;
  optedIn: number;
  idle: number;
  lastScan: number | null;
  pending: number;
}

/** 持久化对话会话（chat.sessions） */
export interface ChatSessionInfo {
  id: string;
  botId?: string | null;
  botName?: string | null;
  projectPath?: string | null;
  title: string;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number | null;
  messageCount: number;
}

/** Explicit, text-only subagent turn in an ordinary desktop chat. Timestamps are epoch ms. */
export interface NamedAgentRun {
  id: string;
  sessionId: string;
  botId: string;
  botName: string;
  prompt: string;
  requestId: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  createdAt: number;
  updatedAt: number;
  preferredModelId: string | null;
  actualModelId?: string;
  reasoningEffort?: ReasoningEffort;
  projectPath: string | null;
  result?: string;
  error?: string;
  retryOf?: string;
  userMessageId: number;
  messageId: number;
}

/** 会话内单条消息（chat.history）；images 为 dataURL 列表（仅用户消息可能携带） */
export interface ChatMessageView {
  /** Present on the assistant message, not its paired user prompt. */
  agentRun?: NamedAgentRun;
  id: number;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  images?: string[];
  attachments?: AttachmentInfo[];
  artifacts?: AttachmentInfo[];
  task?: {
    id: string;
    status: TaskSummary["status"] | "waiting_approval" | "unknown";
    result?: string;
  };
  createdAt: number;
}

/** Local desktop review metadata. Never inject source identifiers into prompts. */
export interface ProjectMemoryProvenance {
  sources?: MemorySummarySource[];
  historicalCheck?: string;
  supersededAt?: number;
  supersededBy?: string | null;
  edited?: boolean;
  /** Computed for active reviewed experience in the exact same project. */
  conflict?: { topic: string; state: "unresolved" };
}

/** 记忆条目：global = 跨项目用户偏好；project = 指定项目约定；bot = 指定机器人经验（memory.list） */
export interface MemoryEntry {
  id: string;
  scope: "global" | "project" | "bot";
  projectPath: string | null;
  botId: string | null;
  content: string;
  createdAt: number;
  updatedAt: number;
  /** Older daemon versions omit capture metadata. */
  source?: "manual" | "automatic";
  pinned?: boolean;
  sourceTaskId?: string | null;
  sourceSessionId?: string | null;
  provenance?: ProjectMemoryProvenance;
  /** Active entries omit state for compatibility with older engines. */
  state?: "active" | "disabled" | "stale";
  validUntil?: number;
  category?: import("./memory.js").MemoryCategory;
  importance?: number;
  accessCount?: number;
  lastAccessedAt?: number;
}

/** Pending, owner-local evidence. This is not a usable memory until reviewed. */
interface MemoryCandidateFields {
  id: string;
  scope: "project";
  projectPath: string;
  content: string;
  createdAt: number;
  revision: number;
}

export interface VerificationCandidate extends MemoryCandidateFields {
  sourceTaskId: string;
  sourceRound: number;
  evidence: { kind: "verification-command"; check: string };
}

export type MemorySummarySource = ThreadMemoryTarget & { turn: number; completedAt: number; verifiedRevision?: string };
export interface SummaryCandidate extends MemoryCandidateFields {
  evidence: { kind: "session-summary"; sources: MemorySummarySource[]; insight?: import("./memory-insights.js").MemorySummaryInsight;
    conflicts?: Array<{ id: string; updatedAt: number }> };
}
export type MemoryCandidate = VerificationCandidate | SummaryCandidate;

/** 群聊默认主对话 ID（保证历史群消息与旧客户端向后兼容） */
export function defaultGroupThreadId(groupId: string): string {
  return `gth_${groupId}`;
}

/** 群内独立对话 / 话题（共享群成员、群规范、群交接与任务板；消息流、上下文与总控计划按对话隔离） */
export interface GroupThreadInfo {
  id: string;
  groupId: string;
  title: string;
  isDefault: boolean;
  messageCount: number;
  lastMessagePreview?: string;
  lastMessageAt?: number;
  createdAt: number;
  updatedAt: number;
}

/** 群聊房间：多个 Bot 在同一项目下并行工作 */
export interface GroupInfo {
  id: string;
  name: string;
  projectPath: string;
  /** 群聊关联的全部项目目录（首项为主项目 projectPath，其余为附加关联项目） */
  projectPaths?: string[];
  /** 群内派发任务的隔离模式（worktree = 每个 Bot 独立工作树，互不踩踏） */
  isolation: TaskIsolation;
  /** 群级共享宪章（GROUP_SOUL.md）：对本群全部 Bot 生效的编码规范、分支策略与协作红线 */
  groupSoul?: string;
  /** Resolved lead. The setting is null for automatic detection, "" for no lead. */
  coordinatorBotId?: string | null;
  coordinatorSetting?: string | null;
  memberIds: string[];
  /** 默认主对话 ID */
  defaultThreadId?: string;
  /** 本群全部对话列表（按最近活跃排序） */
  threads?: GroupThreadInfo[];
  createdAt: number;
  updatedAt: number;
}

/** 决策门可选项（对标 Orca orchestration gate-create --options） */
export interface DecisionGateOption {
  key: string;
  label: string;
  description?: string;
}

export type DecisionGateStatus = "pending" | "resolved" | "rejected" | "cancelled";

/** 群内决策门记录（挂起等待人工或协调者拍板，决断后自动唤醒对应 Bot） */
export interface DecisionGateView {
  id: string;
  groupId: string;
  taskId: string | null;
  boardTaskId: string | null;
  botId: string | null;
  question: string;
  options: DecisionGateOption[];
  status: DecisionGateStatus;
  selectedOption: string | null;
  note: string | null;
  resolvedBy: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

/** 群成员实时状态（group.members / group.member_status） */
export type GroupMemberState =
  | "idle"
  | "queued"
  | "running"
  | "awaiting_approval"
  | "waiting_input"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface GroupMemberStatus {
  threadId?: string;
  botId: string;
  taskId: string | null;
  status: GroupMemberState;
  updatedAt: number;
}

/** 手工发布走 open → claimed。讨论结论独立审批和定向派发，永不进入可抢单池。 */
export type GroupBoardTaskStatus =
  | "open" | "claimed" | "waiting_dependency" | "submitted"
  | "pending_approval" | "revising" | "approved" | "queued" | "running"
  | "completed" | "failed" | "cancelled";

/** 任务板条目的阶段性汇报 */
export interface GroupBoardTaskProgress {
  phase: string;
  summary: string;
  percent?: number;
  timestamp: number;
}

/** 群任务板条目（group.board.list / group.board.updated） */
export interface GroupBoardTaskView {
  id: string;
  groupId: string;
  title: string;
  instruction: string;
  /** 发布者：user 或 Bot ID */
  publisher: string;
  status: GroupBoardTaskStatus;
  /** Optional, immutable same-group predecessor and assignment set by the owner. */
  prerequisiteId?: string | null;
  assigneeBotId?: string | null;
  planSourceId?: number;
  planThreadId?: string | null;
  dependencyIds?: string[];
  /** 仅讨论生成的任务有审批方案。 */
  proposal?: GroupBoardProposal;
  claimedByBotId: string | null;
  /** 认领后绑定的执行任务 ID */
  taskId: string | null;
  progress: GroupBoardTaskProgress[];
  output: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

/** 群消息附加信息（进度 / 结果 / 审批 / 任务板卡片渲染用） */
export interface GroupMessageMeta {
  discussionOnly?: boolean;
  revision?: number;
  editState?: import("./message-changes.js").GroupEditState;
  editedAt?: number;
  sourceMessageId?: number;
  reviewBlocked?: boolean;
  planState?: GroupPlanState;
  planSnapshot?: GroupPlanSnapshot;
  planCommand?: GroupCommandKind;
  /** 查询当时的任务板快照。展示名、标题和状态无需从回复正文反推。 */
  planProgress?: {
    summary: string;
    detail?: string;
    steps: Array<{ id: string; botId?: string; botName: string; title: string; status: GroupBoardTaskStatus }>;
  };
  reviewVerdict?: GroupReviewVerdict;
  /** One read-only correction within the same review, without model text. */
  reviewCorrection?: { issue: "empty" | "format" | "references" | "retry"; result: "PASS" | "BLOCKED" | "invalid" };
  status?: string;
  result?: string;
  runId?: string;
  kind?: string;
  nodeId?: string;
  nodeTitle?: string;
  goalSummary?: string;
  steps?: Array<{ id: string; title: string; expertId?: string }>;
  approvalId?: string;
  riskLevel?: "medium" | "high";
  actionType?: string;
  command?: string;
  filePath?: string;
  changedFiles?: number;
  branch?: string;
  error?: string;
  mode?: "chat" | "task" | "board";
  intent?: GroupMessageIntent;
  modelId?: string;
  /** 流中断时保留的部分回复，不代表任务完成。 */
  incomplete?: boolean;
  replyToId?: number;
  replyTo?: {
    id: number;
    author?: string | null;
    snippet: string;
  };
  /** 任务板卡片：关联条目、动作类型与本条汇报的阶段信息 */
  boardTaskId?: string;
  /** Files carried forward from the same step on an explicitly requested retry. */
  restoredFiles?: number;
  boardAction?: "published" | "claimed" | "progress" | "proposed" | "revising" | "revised" | "approved" | "dispatched" | "completed" | "failed" | "cancelled";
  boardTitle?: string;
  phase?: string;
  percent?: number;
  /** 仅来自公开回答的思路摘要与群聊事件时间。 */
  replyProgress?: {
    summary?: string;
    startedAt: number;
    firstTextAt?: number;
    finishedAt: number;
    retries?: number;
    didCompact?: boolean;
  };
  /** 旧数据仅用于判断是否发生过推理，不展示原文。 */
  thinking?: string;
  thinkingDurationMs?: number;
  /** 本条消息通过 / 召唤的本机 Skills */
  skills?: Array<{ id?: string; name?: string }>;
  /** 群聊并发派活任务会话框批次 */
  taskSessionBatch?: boolean;
  /** 自动派活成功的各成员目标，按 dispatches 中非空 taskId 的顺序排列。 */
  goals?: string[];
  prompt?: string;
  dispatches?: Array<{
    botId: string;
    botName: string;
    workerId: string;
    taskId: string;
    status: string;
  }>;
  /** Bot 间自主协作邮箱事件（对标 Orca orchestration send/reply） */
  collabKind?: "mail" | "mail_reply" | "status";
  mailId?: number;
  mailType?: "question" | "handoff" | "status";
  /** Plain text supplied by the requesting member. The gate owns the actual scope. */
  requestText?: string;
  fromBotId?: string;
  toBotId?: string;
  subject?: string;
  replyToMailId?: number;
  /** 决策门交互卡片（对标 Orca gate-create / gate-resolve） */
  gateId?: string;
  gateQuestion?: string;
  gateOptions?: DecisionGateOption[];
  gateStatus?: DecisionGateStatus;
  selectedOption?: string | null;
  gateNote?: string | null;
  /** 派发熔断标记（连续 3 次启动失败触发 circuit_broken） */
  circuitBroken?: boolean;
  /** 总控计划结构化步骤清单（供桌面端渲染卡片，旧消息回退解析正文） */
  planSteps?: Array<{
    id: string;
    botId: string;
    botName: string;
    title: string;
    kind?: "analysis" | "edit" | "verify" | "general";
    dependencyIds?: string[];
  }>;
  coordinatorBotId?: string;
  /** 自动派活元数据 */
  autoDispatchFromChat?: boolean;
  /** 引擎根据消息意图在「群内讨论 ↔ 立即开工」间自动切换后的实际模式 */
  autoSwitchedMode?: "chat" | "task";
  /** 中途纠偏 / 方向调整确认元数据 */
  planSteer?: boolean;
  groupSteer?: boolean;
  steeredBots?: Array<{ botId: string; botName: string; taskId: string }>;
  pendingStepsCount?: number;
  /** 本条用户消息携带的图片附件有序 ID（与消息 attachments 同源，便于派发与识别定位）。 */
  attachmentIds?: string[];
  /** 多图识别结果：按识别输入顺序对应 attachmentIds；未识别/失败时保留状态与原因。 */
  imageRecognition?: import("./group-attachments.js").GroupImageRecognition;
}

/** A history window can omit every plan transition. Include the thread's current projection independently. */
export interface GroupMessagesResult {
  groupId: string;
  threadId?: string;
  messages: GroupMessageView[];
  plan?: GroupPlanSnapshot;
}

/** 群内单条消息（group.messages / group.message） */
export interface GroupMessageView {
  id: number;
  groupId: string;
  threadId?: string;
  sender: "user" | "bot" | "system";
  botId: string | null;
  kind: "text" | "progress" | "result" | "approval" | "board" | "collab" | "gate";
  content: string;
  /** 有序图片附件（新协议，字节通过 attachment.get 读取）。与 images 合计最多 4 张。 */
  attachments?: AttachmentInfo[];
  /** 历史内联 dataURL（旧版纯文本 / 单图消息），只读兼容，新消息不再写入。 */
  images?: string[];
  taskId: string | null;
  meta: GroupMessageMeta | null;
  createdAt: number;
}

// ---------- Worker（Orca 式并行执行体：Dispatch + 独立 worktree + agent） ----------

/** worker 运行时：builtin = 内置模型流；cli = 外部 CLI agent + 真 PTY（二期） */
export type WorkerAgentKind = "builtin" | "cli";

/** worker 状态：执行态沿用群成员状态机；released = 已释放（不再接收指令） */
export type WorkerState = GroupMemberState | "released";

/** worker 视图（worker.list / worker.show / worker.created） */
export interface WorkerInfo {
  id: string;
  agentKind: WorkerAgentKind;
  /** cli 运行时实际拉起的 agent（claude / codex / gemini / kimi / custom） */
  agent: string | null;
  /** persona / 模型来源（群聊派发时为群成员机器人） */
  botId: string | null;
  groupId: string | null;
  groupThreadId?: string;
  projectPath: string;
  /** 执行记录（轮次载体）；worker 与 task 1:1，轮次记在 task_rounds */
  taskId: string | null;
  /** 归属的跨任务 Run / RunTask（DAG 派发时非空） */
  runId: string | null;
  runTaskId: string | null;
  worktreePath: string | null;
  branchName: string | null;
  baseRef: string | null;
  state: WorkerState;
  round: number;
  keepOpen: boolean;
  /** 队列被暂停（interrupt 之后）：排队指令保留，需 instruct / override 恢复 */
  paused: boolean;
  queuedInstructions: number;
  currentInstructionId: number | null;
  /** cli 运行时的终端句柄（二期） */
  terminalId: string | null;
  releasedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type WorkerInstructionState = "queued" | "running" | "done" | "failed" | "cancelled" | "overridden";

/** 指令队列条目（可覆盖；邮箱消息不可覆盖） */
export interface WorkerInstruction {
  id: number;
  workerId: string;
  prompt: string;
  source: "user" | "coordinator" | "run";
  state: WorkerInstructionState;
  /** 幂等键：同一 worker 内重复提交返回既有条目 */
  requestId: string | null;
  round: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  overriddenBy: string | null;
  overriddenAt: number | null;
}

/** worker.read 的转录条目（source = transcript） */
export interface WorkerTranscriptItem {
  /** 全局递增游标（task_events.seq） */
  cursor: number;
  taskId: string;
  type: string;
  text: string;
  createdAt: number;
}

export interface WorkerReadResult {
  workerId: string;
  source: "transcript" | "screen";
  items: WorkerTranscriptItem[];
  /** source = screen 时的当前屏幕文本（去转义后的可见缓冲尾部） */
  screen?: string;
  oldestCursor: number;
  nextCursor: number;
  latestCursor: number;
  truncated: boolean;
  limited: boolean;
}

export interface WorkerWaitResult {
  workerId: string;
  /** turn_complete = 内置运行时回合结束；tui_idle = cli 运行时 TUI 空闲；exit = 进程退出 / worker 已释放 */
  outcome: "turn_complete" | "tui_idle" | "exit" | "timed_out";
  state: WorkerState;
  round: number;
}

export type MailboxMessageType = "status" | "question" | "dispatch" | "handoff" | "worker_done" | "escalation";

/** 持久邮箱消息（只追加；一期仅 worker → 协调者 的 worker_done / question 与按 id 回复） */
export interface MailboxMessage {
  id: number;
  /** 发送方 worker（协调者发出时为 null） */
  workerId: string | null;
  /** 收件地址：coordinator | worker:<id> */
  to: string;
  type: MailboxMessageType;
  subject: string;
  body: string;
  priority: number;
  delivery: "queue" | "immediate";
  replyTo: number | null;
  requestId: string | null;
  state: "pending" | "handled";
  createdAt: number;
  handledAt: number | null;
}

export type WorkerAuditAction =
  | "instruct"
  | "override"
  | "interrupt"
  | "stop"
  | "abandon"
  | "release"
  | "keep_open";

/** 指令改写与生命周期审计（被覆盖的指令原文留痕，但不进入模型上下文） */
export interface WorkerAuditEntry {
  id: number;
  workerId: string;
  action: WorkerAuditAction;
  actor: string;
  originalInstructionId: number | null;
  originalPrompt: string | null;
  newPrompt: string | null;
  reason: string | null;
  createdAt: number;
}

/** 未实现（二期）能力的统一错误码：客户端据此提示「暂未支持」而不是参数错误 */
export const NOT_IMPLEMENTED_RPC_ERROR = -32004;

// ---------- 跨任务 Run / Task DAG（二期） ----------

export type RunStatus = "active" | "completed" | "failed" | "cancelled";

export interface RunInfo {
  id: string;
  objective: string;
  /** Run 的工作目录（缺省时派发回落到首个已注册项目） */
  projectPath: string | null;
  status: RunStatus;
  taskCount: number;
  createdAt: number;
  updatedAt: number;
}

/** pending = 依赖未满足；ready = 可派发；dispatched = 已起 worker；blocked = 上游失败/熔断 */
export type RunTaskStatus = "pending" | "ready" | "dispatched" | "completed" | "failed" | "blocked";

/** A confirmed interface is immutable input; candidates never write into the user's checkout. */
export type RunTaskContract =
  | { kind: "interface" }
  | { kind: "candidate"; writePaths: string[]; checks: string[] }
  | { kind: "integration"; checks: string[] };

export interface RunTaskInfo {
  contract?: RunTaskContract;
  evidence?: {
    baseRef: string;
    commitSha?: string;
    passedChecks: number;
    totalChecks: number;
    delivery?: TaskCheckpoint["delivery"];
    inputs: Array<{ id: string; version: string }>;
  };
  id: string;
  runId: string;
  spec: string;
  /** 依赖的 run task id 列表（全部 completed 才 ready） */
  deps: string[];
  status: RunTaskStatus;
  /** 指定专家（缺省取第一个可用专家） */
  expertId: string | null;
  /** 指定模型（逻辑模型 id）；缺省按专家档位自动路由 */
  preferredModelId: string | null;
  workerId: string | null;
  taskId: string | null;
  /** 重试链：指向被重试的 run task */
  retryOf: string | null;
  /** 该重试链上已失败的次数（含本条） */
  attempts: number;
  note: string | null;
  result: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RunDetail {
  run: RunInfo;
  tasks: RunTaskInfo[];
}

/** worker.start：拉起 cli 运行时 worker（外部 agent + 真 PTY） */
export interface WorkerStartParams {
  /** 首条指令（Orca 式 argv 槽位：`<cmd> [args] -- "<spec>"`） */
  spec: string;
  /** 已知 agent：claude | codex | gemini | kimi；与 command 二选一 */
  agent?: string;
  /** 显式命令（自定义 / 联调用），优先于 agent；[file, ...args] */
  command?: string[];
  model?: string;
  effort?: string;
  /** 工作目录（缺省取群项目 / 首个已注册项目） */
  projectPath?: string;
  groupId?: string;
  botId?: string;
  runId?: string;
  runTaskId?: string;
  keepOpen?: boolean;
}


/** 目录条目（fs.list） */
export interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
  /** 快速打开不沿链接递归扫描其他目录。 */
  isSymlink?: boolean;
  size: number;
  mtime: number;
}

export const MAX_BATCH_FILES = 8;
export const FsReadBatchParamsSchema = z.object({
  paths: z.array(z.string().trim().min(1).max(4096)).min(1).max(MAX_BATCH_FILES)
}).strict();

/** fs.readBatch 与请求路径一一对应，成功时 path 为解析后的真实路径。 */
export type FsReadBatchResult = Array<FsReadResult | { path: string; error: string }>;

/** 文件读取结果（fs.read）：二进制文件不返回内容 */
export interface FsReadResult {
  path: string;
  content: string;
  size: number;
  mtime: number;
  /** 超过编辑上限被截断 */
  truncated: boolean;
  binary: boolean;
  /** fs.read 传 encoding:"base64" 时的 data URL（图片 / PDF 行内预览用） */
  dataUrl?: string;
  /** 与 dataUrl 对应的 MIME（由内容魔数与扩展名推断） */
  mimeType?: string;
}

/** 个人页账户总览（account.overview）：本机引擎真实用量 + 云账号会话状态 */
export interface AccountOverview {
  device: { name: string; version: string; platform: string };
  cloud: { linked: boolean; cloudUrl: string };
  usage30d: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    successRate: number;
  };
  byModel: Array<{ modelId: string; requests: number; inputTokens: number; outputTokens: number }>;
  tasks: { total: number; active: number; done30d: number };
}

/** 用量分析的单日聚合（usage.stats） */
export interface UsageStatsDaily {
  /** 本地时区日期 YYYY-MM-DD */
  date: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

/** 用量分析的分组切片（按模型 / 按入口 / 按工具） */
export interface UsageStatsSlice {
  key: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

/** 设置页「简介 / 用量分析」数据（usage.stats）；taskId 传入时只统计该任务（输入框的上下文用量） */
export interface UsageStats {
  days: number;
  taskId: string | null;
  totals: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    successRate: number;
  };
  daily: UsageStatsDaily[];
  byModel: UsageStatsSlice[];
  bySource: UsageStatsSlice[];
  tools: UsageStatsSlice[];
  /** 连续使用天数 */
  streakDays: number;
  /** 统计区间内有消耗的天数 */
  activeDays: number;
  /** 最长会话时长（毫秒，按对话消息首末时间） */
  longestSessionMs: number;
}

// ---------- 交互终端镜像（远控） ----------

/** 交互式终端会话（terminal.list / terminal.create） */
export interface TerminalInfo {
  terminalId: string;
  cwd: string;
  shell: string;
  pid: number;
  cols: number;
  rows: number;
}

/** terminal.attach：挂上后宿主只把该终端的输出推给这条连接 */
export interface TerminalAttachResult {
  terminalId: string;
  info: TerminalInfo;
  /** 挂上时刻的输出快照（滚屏缓冲） */
  snapshot: string;
}

/** 输入租约：同一时刻只允许一个远端写入某个终端 */
export interface TerminalInputLease {
  granted: boolean;
  /** 当前持有者（clientId）；无持有者或已过期为 null */
  holder: string | null;
  expiresAt: number | null;
}

// ---------- 推送注册（远控） ----------

export interface PushRegistration {
  /** Expo Push Token；仅在宿主声明 notifications.harmony-push.v1 时可注册 HarmonyOS NEXT Push Kit Token。 */
  token: string;
  platform: "ios" | "android" | "web" | "harmony";
  /** 设备名，便于宿主侧展示与排错 */
  clientName?: string;
}
