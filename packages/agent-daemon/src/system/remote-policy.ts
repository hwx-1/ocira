import { RemoteGroups } from "./remote-groups.js";
import fs from "node:fs";
import path from "node:path";
import { daemonDb, type TaskRow } from "../db/sqlite.js";
import { repoRootOf } from "../sandbox/git-worktree.js";
import { engineSettings } from "./settings.js";

/** 远端可读的方法（只读，不改变本机状态） */
const READ_ONLY_METHODS = new Set([
  "system.ping",
  "system.diagnostics",
  "task.list",
  "task.events",
  "task.followUp.list",
  "approval.list",
  "job.list",
  "job.output",
  "project.list",
  "experts.list",
  "models.snapshot",
  "chat.sessions",
  "chat.history",
  "history.syncStatus",
  "usage.stats",
  "account.overview",
  "worktree.diff",
  "worktree.fileDiff",
  "worktree.list",
  "git.status",
  "git.changes",
  "git.fileDiff",
  "git.diff",
  "remote.status",
  "remote.subscribe",
  "remote.ack",
  "remote.unsubscribe",
  "computer.sessionStatus"
]);

/** 需要「允许下发任务」开关放行的方法（会改变任务、工作树或上传附件） */
const DISPATCH_METHODS = new Set([
  "task.start",
  "task.followUp",
  "task.enqueue",
  "chat.send",
  "attachment.upload",
  "task.rename",
  "task.setPlanApproval",
  "task.archive",
  "task.unarchive",
  "task.followUp.update",
  "task.followUp.delete",
  "task.followUp.prioritize",
  "worktree.apply",
  "worktree.discard",
  "voice.transcribe"
]);

/** 需要「允许处理审批」开关放行的方法（电脑动作本身还会逐次强制人工确认） */
const APPROVAL_METHODS = new Set([
  "approval.resolve",
  "computer.remoteScreenshot",
  "computer.remoteClick",
  "computer.remoteType",
  "computer.remoteKeys",
  "computer.remoteScroll",
  "computer.sessionStart",
  "computer.streamStart",
  "computer.streamStop"
]);

/** 范围内的停止类操作不要求写权限（让远端能把跑偏的任务或实时桌面会话立刻停下来） */
const ALWAYS_ALLOWED_METHODS = new Set(["task.cancel", "chat.cancel", "computer.sessionStop"]);

/** 终端镜像：受「允许远程终端」开关约束（输入还需持有租约） */
const TERMINAL_METHODS = new Set([
  "terminal.list",
  "terminal.attach",
  "terminal.detach",
  "terminal.claimInput",
  "terminal.releaseInput",
  "terminal.input"
]);

/** 只影响该配对自身状态的方法（推送凭证注册），不涉及本机业务数据 */
const CLIENT_STATE_METHODS = new Set(["notifications.registerPush", "notifications.unregisterPush"]);

/** 插件安装/授权/信任/重启只允许本机或已验证桌面连接；远端仅可读取脱敏状态。 */
const PLUGIN_READ_METHODS = new Set(["pluginV2.list", "pluginV2.get", "pluginV2.diagnostics"]);

const outside = "任务不存在、已失效或不在远程开放范围";
type Fields = Record<string, unknown>;
type Job = { taskId: string; workspacePath: string };
const real = (value: unknown) => {
  if (typeof value !== "string" || !value.trim() || !path.isAbsolute(value)) return;
  try { return fs.realpathSync.native(path.resolve(value)); } catch { return; }
};

/** One synchronous authorization decision. Never cache a decision across a
 * request, an await, or a settings change (including symlink retargeting). */
export class RemotePolicy {
  readonly groups: RemoteGroups;
  constructor(readonly scope = engineSettings.get().remote, private readonly pairingId?: string) {
    this.groups = new RemoteGroups(this);
  }

  get restricted() { return this.scope.allowedProjects.length > 0; }

  private roots?: (string | undefined)[];
  workspaceDenial(value: unknown) {
    if (!this.restricted) return null;
    if (typeof value !== "string" || !value.trim()) return "无法确定任务所属工作区，已按远程项目范围拒绝";
    const target = real(value);
    if (!target) return "工作区不存在或无法解析真实路径";
    this.roots ??= this.scope.allowedProjects.map(real);
    return this.roots.some(root => {
      if (!root) return false;
      const relative = path.relative(root, target);
      return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
    }) ? null : "工作区不在远程开放范围内";
  }

  private rootsDenial(roots: unknown) {
    if (!this.restricted) return null;
    return Array.isArray(roots) && roots.every(root => !this.workspaceDenial(root))
      ? null : "附加目录不在远程开放范围";
  }

  taskDenial(task?: TaskRow) {
    if (!task || (task.groupId && !this.groups.visible(daemonDb.getGroup(task.groupId)))) return outside;
    const denial = this.workspaceDenial(task.workspacePath);
    if (denial || !this.restricted) return denial;
    try { return this.rootsDenial(JSON.parse(task.extraRootsJson ?? "[]")); }
    catch { return "附加目录不在远程开放范围"; }
  }

  private tasks = new Map<string, boolean>();
  taskId(id: unknown): boolean {
    if (typeof id !== "string" || !id) return false;
    if (!this.tasks.has(id)) this.tasks.set(id, !this.taskDenial(daemonDb.getTask(id)));
    return this.tasks.get(id)!;
  }

  job(job?: Job) {
    return !!job && this.taskId(job.taskId) && !this.workspaceDenial(job.workspacePath);
  }

  chat(id: string, requested?: unknown) {
    const session = daemonDb.getChatSession(id);
    if (!session || session.groupId || (session.botId && !this.bot(session.botId))) return false;
    const origin = daemonDb.remoteChatOrigin(id);
    if (!origin) return !this.workspaceDenial(session.projectPath);
    if (origin.pairingId !== this.pairingId) return false;
    if (requested && real(requested) !== real(origin.projectPath)) return false;
    return !origin.projectPath || !this.workspaceDenial(origin.projectPath);
  }

  private bot(id: unknown) {
    const bot = typeof id === "string" && daemonDb.getBot(id);
    return !!bot && !this.workspaceDenial(bot.project_path);
  }

  private repository(cwd: unknown) {
    const denial = this.workspaceDenial(cwd);
    if (denial || !this.restricted) return denial;
    try { return this.workspaceDenial(repoRootOf(String(cwd))); }
    catch { return "无法确认仓库范围"; }
  }

  denial(method: string, p: Fields): string | null {
    const s = this.scope;
    if (!s.enabled) return "桌面端未开放远程操作";
    if (["collab.status", "collab.worktrees", "collab.branches", "collab.plan", "git.mergePlan", "git.pushPlan"].includes(method)) return this.repository(p.cwd ?? p.projectPath);
    // These use opaque IDs; the service re-authorizes the stored repository and worktrees.
    if (method === "collab.operation" || method === "collab.reconcile") return null;
    if (["git.commitExecute", "git.mergeExecute", "git.pushExecute"].includes(method)) {
      return s.allowGitWrite && s.allowDispatch ? null : "未开放远程 Git 写入";
    }
    if (method.startsWith("group.") || method === "bot.list") return this.groups.denial(method, p);
    if (method === "task.reviewBotResult") {
      if (!s.allowBotReview) return "桌面端未开放手机验收";
    } else if (TERMINAL_METHODS.has(method)) {
      // A shell can change cwd, so an initial working directory is not a boundary.
      return s.allowTerminal && !this.restricted ? null : "桌面端未开放远程终端镜像或已限制项目范围";
    } else if (APPROVAL_METHODS.has(method)) {
      if (!s.allowApprovals) return "桌面端未开放远程审批";
    } else if (DISPATCH_METHODS.has(method)) {
      if (!s.allowDispatch) return "桌面端未开放远程下发任务";
      if (Array.isArray(p.skillIds) && p.skillIds.length) return "本机 Skill 只能从桌面端显式调用";
    } else if (!READ_ONLY_METHODS.has(method) && !ALWAYS_ALLOWED_METHODS.has(method) &&
        !CLIENT_STATE_METHODS.has(method) && !PLUGIN_READ_METHODS.has(method)) {
      return "远程操作未开放该能力";
    }

    if (this.restricted && ["system.diagnostics", "history.syncStatus", "account.overview"].includes(method)) {
      return "限制项目范围后不开放整机摘要";
    }
    if (method.startsWith("computer.") && this.restricted && method !== "computer.sessionStop") {
      return "限制项目范围后不开放整机操控";
    }
    if (method === "approval.resolve") {
      if (
        p.scope === "conversation" ||
        p.scope === "server-readonly" ||
        p.scope === "tool" ||
        p.scope === "permanent-readonly" ||
        p.scope === "permanent-tool"
      ) {
        return "仅可在本机桌面端为当前对话或任务设置持久授权";
      }
      const approval = daemonDb.getApproval(String(p.approvalId ?? ""));
      if (approval && daemonDb.getTask(approval.taskId)?.groupId && !this.groups.grants.decide) return "桌面端未开放群聊决策";
      return approval && this.approval(approval.taskId) ? null : "审批不存在、已失效或不在远程开放范围";
    }
    if (method.startsWith("task.") && p.botId && !this.bot(p.botId)) return outside;
    if (method === "task.start" || method === "task.enqueue") {
      return this.workspaceDenial(typeof p.workspace === "string" ? p.workspace.trim() : p.workspace)
        ?? this.rootsDenial(p.extraRoots ?? []);
    }
    if (method === "chat.history" || method === "chat.send") {
      if ((p.sessionId || method === "chat.history") && !this.chat(String(p.sessionId ?? ""), p.projectPath)) return outside;
      if ([p.botId, p.summonedBotId].some(id => id && !this.bot(id))) return outside;
      if (p.projectPath) return this.workspaceDenial(String(p.projectPath).trim());
    }
    if (method === "job.output") return this.job(daemonDb.getJob(String(p.jobId ?? ""))) ? null : outside;
    if (method.startsWith("git.") || method === "worktree.list") return this.repository(p.cwd);
    if (method === "task.list") return null;
    if (method === "job.list" || method === "task.events" || method === "remote.subscribe" || method === "usage.stats") {
      if (!p.taskId) return method === "usage.stats" && this.restricted ? outside : null;
    } else if (!method.startsWith("task.") && !method.startsWith("worktree.")) return null;
    if (!p.taskId) return "缺少 taskId，无法确定任务所属工作区";
    const task = daemonDb.getTask(String(p.taskId));
    if (task?.groupId && !READ_ONLY_METHODS.has(method) && !this.groups.grants.send) return "桌面端未开放群聊派发";
    return this.taskDenial(task);
  }

  approval(taskId: string) {
    return taskId.startsWith("remote_") ? !this.restricted : this.taskId(taskId);
  }

  /** Use the persisted task owner, even when the event body omits taskId. */
  taskEvent(event: Fields, taskId: string) {
    if (event.taskId !== undefined && event.taskId !== taskId) return false;
    if (String(event.type).startsWith("group.")) return false;
    const payload = event.payload as Fields | undefined;
    if (event.type === "task.artifact_created" || event.type === "computer.action" ||
        event.desktopOnly || payload?.externalOutput || payload?.escalated ||
        (String(event.actionType).startsWith("computer.") && payload?.source === "agent")) return false;
    return String(event.type).startsWith("approval.") ? this.approval(taskId) : this.taskId(taskId);
  }

  event(event: Fields): Fields | undefined {
    if (!this.scope.enabled) return;
    const type = String(event.type);
    if (type === "remote.rows_changed") {
      const ids = (values: unknown) => Array.isArray(values) ? values.filter(id => this.taskId(id)) : [];
      return { type, scope: event.scope, snapshotId: "", changedIds: ids(event.changedIds), removedIds: ids(event.removedIds) };
    }
    if (type === "terminal.output" || type === "terminal.exit") {
      return !this.denial("terminal.list", {}) ? event : undefined;
    }
    if (type === "bot.run.updated" && this.taskId(event.taskId)) return { type, taskId: event.taskId };
    if (type.startsWith("group.") || type === "bot.updated") return this.groups.event(event);
    if (type === "project.added" || type === "project.removed") return !this.workspaceDenial(event.path) ? event : undefined;
    if (typeof event.taskId === "string") return this.taskEvent(event, event.taskId) ? event : undefined;
    if (type === "git.changed" && !this.workspaceDenial(event.cwd)) return event;
    if (type === "models.updated" || type === "project.updated") return { type };
    return;
  }
}
