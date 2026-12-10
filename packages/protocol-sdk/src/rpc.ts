import { z } from "zod";
import type { DagExecutionPlan, DagNodeStatus } from "./dag.js";
import type { TaskModelChoice, TaskModelOption } from "./model-pool.js";

export const RpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: z.enum([
    "task.start",
    "task.cancel",
    "task.list",
    "task.events",
    "task.followUp",
    "task.enqueue",
    "task.claim",
    "task.release",
    "task.archive",
    "task.unarchive",
    "worktree.diff",
    "worktree.apply",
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
    "git.status",
    "git.diff",
    "git.commitMessage",
    "git.commit",
    "git.push",
    "git.prDraft",
    "git.prStatus",
    "git.prCreate",
    "approval.resolve",
    "approval.list",
    "experts.list",
    "experts.save",
    "models.snapshot",
    "models.addPersonal",
    "models.addEndpoint",
    "models.toggleEndpoint",
    "models.deleteEndpoint",
    "models.probeEndpoint",
    "models.createLogicalModel",
    "models.deleteLogicalModel",
    "models.fetchRemoteModels",
    "local.scanAgents",
    "local.importAgent",
    "chat.send",
    "chat.cancel",
    "chat.sessions",
    "chat.history",
    "chat.renameSession",
    "chat.deleteSession",
    "chat.archiveSession",
    "chat.restoreSession",
    "project.add",
    "project.remove",
    "project.list",
    "attachment.upload",
    "plugin.list",
    "plugin.install",
    "plugin.uninstall",
    "plugin.toggle",
    "memory.list",
    "memory.add",
    "memory.update",
    "memory.delete",
    "bot.create",
    "bot.update",
    "bot.delete",
    "bot.list",
    "group.create",
    "group.rename",
    "group.delete",
    "group.list",
    "group.addMember",
    "group.removeMember",
    "group.send",
    "group.messages",
    "group.members",
    "fs.list",
    "fs.read",
    "fs.write",
    "fs.create",
    "fs.rename",
    "fs.delete",
    "fs.openExternal",
    "account.overview",
    "usage.stats",
    "system.ping",
    "system.diagnostics",
    "voice.transcribe",
    "computer.frontApp",
    "computer.permissions",
    "system.selfcheck",
    "history.scan",
    "history.import",
    "remote.status",
    "remote.pair",
    "remote.revoke",
    "settings.get",
    "settings.update",
    "settings.reset",
    "settings.export",
    "cloud.session",
    "cloud.status",
    "auth.status",
    "auth.setup",
    "auth.login",
    "auth.logout",
    "auth.verify"
  ]),
  params: z.record(z.unknown()).optional()
});

export type RpcRequest = z.infer<typeof RpcRequestSchema>;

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
  diff: string;
}

export type DaemonEvent = (
  | {
      type: "dag.plan_created";
      taskId: string;
      plan: DagExecutionPlan;
    }
  | {
      type: "dag.node_update";
      taskId: string;
      nodeId: string;
      expertId: string;
      title?: string;
      status: DagNodeStatus;
      outputChunk?: string;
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
      type: "task.finished";
      taskId: string;
      status: "completed" | "failed" | "cancelled";
    }
  | {
      type: "task.follow_up";
      taskId: string;
      prompt: string;
      round: number;
    }
  | {
      /** 执行中追问进入排队（本轮结束后自动续跑） */
      type: "task.follow_up_queued";
      taskId: string;
      prompt: string;
      position: number;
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
      branch: string;
      changedFiles: number;
      diffStat: string;
      hasChanges: boolean;
    }
  | {
      type: "worktree.applied";
      taskId: string;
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
      type: "approval.required";
      approvalId: string;
      taskId: string;
      riskLevel: "medium" | "high";
      actionType:
        | "pty.execCommand"
        | "fs.writeFile"
        | "computer.screenshot"
        | "computer.click"
        | "computer.type"
        | "computer.keys"
        | "computer.scroll";
      summary: string;
      payload: { command?: string; filePath?: string; unifiedDiff?: string };
    }
  | {
      /** 审批已出结论：人工决策，或被审批策略自动放行 / 超时拒绝（auto = 非人工） */
      type: "approval.resolved";
      approvalId: string;
      taskId: string;
      approved: boolean;
      auto?: boolean;
      reason?: string;
    }
  | {
      type: "pty.stdout";
      taskId: string;
      chunk: string;
    }
  | {
      type: "chat.delta";
      chatId: string;
      sessionId?: string;
      delta: string;
    }
  | {
      type: "chat.done";
      chatId: string;
      sessionId?: string;
      logicalModelId: string;
      endpointId: string;
      /** 实际使用的模型与用户所选不一致时，说明发生了自动降级 */
      fellBack: boolean;
      usage?: { inputTokens: number; outputTokens: number };
    }
  | {
      type: "chat.error";
      chatId: string;
      sessionId?: string;
      message: string;
    }
  | {
      type: "models.updated";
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
      type: "memory.updated";
    }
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
  | {
      type: "group.updated";
      groupId: string;
    }
  | {
      /** 群内新消息（用户发言 / Bot 进度 / 结果 / 审批卡片），已持久化 */
      type: "group.message";
      groupId: string;
      message: GroupMessageView;
    }
  | {
      /** 群成员实时状态（驱动成员状态 pill，不持久化） */
      type: "group.member_status";
      groupId: string;
      botId: string;
      taskId: string | null;
      status: GroupMemberState;
    }
  | {
      /** 用户级文件操作落盘通知（多窗口刷新用） */
      type: "fs.changed";
      path: string;
      kind: "write" | "create" | "rename" | "delete";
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
) & {
  /** 任务级事件由 daemon 持久化后附带的全局递增序号，客户端据此做断线续传去重 */
  seq?: number;
};

/** task.list 返回的任务摘要（共享队列字段供 Web 队列卡片 / CLI /queue 使用） */
export interface TaskSummary {
  id: string;
  prompt: string;
  workspacePath: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  priority: number;
  claimedBy: string | null;
  parentTaskId: string | null;
  claimMode: "auto" | "manual";
  expertId: string | null;
  modelChoice?: TaskModelChoice;
  modelName?: string;
  modelSource?: TaskModelOption["source"];
  /** 归档时间（仅 task.list?archived=true 返回） */
  archivedAt?: number | null;
  createdAt: number;
  updatedAt: number;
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

/** 上传的图片附件（attachment.upload 返回；任务派发时以 attachmentIds 引用） */
export interface AttachmentInfo {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt: number;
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

/** 持久化对话会话（chat.sessions） */
export interface ChatSessionInfo {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

/** 会话内单条消息（chat.history）；images 为 dataURL 列表（仅用户消息可能携带） */
export interface ChatMessageView {
  id: number;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  images?: string[];
  createdAt: number;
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
}

/** 自定义机器人（持久身份）：expert 提供 Soul 基座，persona 为岗位补充设定 */
export interface BotInfo {
  id: string;
  name: string;
  /** 吉祥物头像（emoji 或短字符） */
  avatar: string;
  expertId: string;
  persona: string;
  preferredModelId: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 群聊房间：多个 Bot 在同一项目下并行工作 */
export interface GroupInfo {
  id: string;
  name: string;
  projectPath: string;
  /** 群内派发任务的隔离模式（worktree = 每个 Bot 独立工作树，互不踩踏） */
  isolation: TaskIsolation;
  memberIds: string[];
  createdAt: number;
  updatedAt: number;
}

/** 群成员实时状态（group.members / group.member_status） */
export type GroupMemberState =
  | "idle"
  | "queued"
  | "running"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface GroupMemberStatus {
  botId: string;
  taskId: string | null;
  status: GroupMemberState;
  updatedAt: number;
}

/** 群消息附加信息（进度 / 结果 / 审批卡片渲染用） */
export interface GroupMessageMeta {
  status?: string;
  nodeTitle?: string;
  approvalId?: string;
  riskLevel?: "medium" | "high";
  actionType?: string;
  command?: string;
  filePath?: string;
  changedFiles?: number;
  branch?: string;
  error?: string;
}

/** 群内单条消息（group.messages / group.message） */
export interface GroupMessageView {
  id: number;
  groupId: string;
  sender: "user" | "bot" | "system";
  botId: string | null;
  kind: "text" | "progress" | "result" | "approval";
  content: string;
  taskId: string | null;
  meta: GroupMessageMeta | null;
  createdAt: number;
}

/** 目录条目（fs.list） */
export interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mtime: number;
}

/** 文件读取结果（fs.read）：二进制文件不返回内容 */
export interface FsReadResult {
  path: string;
  content: string;
  size: number;
  mtime: number;
  /** 超过编辑上限被截断 */
  truncated: boolean;
  binary: boolean;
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
