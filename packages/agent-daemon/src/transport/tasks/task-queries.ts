import fs from "node:fs";
import { daemonDb, type TaskRow } from "../../db/sqlite.js";
import { removeWorktreeDir, repoRootOf } from "../../sandbox/git-worktree.js";
import { readCheckpoint } from "../../system/task-checkpoint.js";
import { attachmentInfo } from "../../system/attachments.js";
import { historySync } from "../../system/history-sync.js";
import { engineSettings } from "../../system/settings.js";
import { buildTaskListSync } from "../../system/remote-sync.js";
import { checkForTask } from "../../system/github-check.js";
import { currentReturnAttempt } from "../../system/bot-review.js";
import type { TaskRpcContext, TaskRoutes } from "./rpc.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";

export class TaskQueries {
  constructor(
    private readonly host: Pick<TaskHost,
      | "broadcast" | "emit" | "scheduleRowsChanged"
      | "taskSnapshots"
    >,
    private readonly tasks: Pick<TaskRuntime, "state">
  ) {}

  /**
   * 撤回某一轮对话：写入可回放的撤回事件，客户端据此隐藏该轮（含）之后的全部内容。
   * 不物理删除事件，保证断线重连 / 重新打开会话后撤回状态仍然生效（不会「复活」）。
   */
  public recallTaskRound(taskId: string, rawRound: unknown): { taskId: string; round: number } {
    const task = daemonDb.getTask(taskId);
    if (!task) throw new Error(`任务不存在: ${taskId}`);
    const round = Number(rawRound);
    if (!Number.isInteger(round) || round < 1 || round > 999) throw new Error("撤回的对话轮次非法");
    this.host.broadcast({ type: "task.round_recalled", taskId, round, timestamp: Date.now() });
    return { taskId, round };
  }

  readonly routes: TaskRoutes = {
    "task.artifacts": ({ params, remote, reply }) => {
      if (remote) throw new Error("文件成果目前仅在本机桌面端使用");
      const taskId = String(params.taskId || "");
      if (!daemonDb.getTask(taskId)) throw new Error("任务不存在");
      const artifacts = daemonDb.listTaskArtifacts(taskId).flatMap(({ id, round }) => {
        const row = daemonDb.getAttachment(id);
        return row && fs.existsSync(row.filePath) ? [{ ...attachmentInfo(row), round }] : [];
      });
      reply({ artifacts });
    },
    "task.reviewBotResult": async ({ reviewBotResult, reply }) => {
      const receipt = await reviewBotResult();
      reply(receipt);
    },
    "task.get": ({ params, remote, reply }) => {
      const taskId = String(params.taskId || "").trim();
      if (!taskId) throw new Error("task.get 必须提供 taskId");
      const row = daemonDb.getTask(taskId) as (TaskRow & { attachmentIdsJson?: string | null }) | undefined;
      if (!row) {
        reply(null);
        return;
      }
      const desktopReview = params.includeBotReview === true && !remote;
      const execution = daemonDb.getTaskRound(row.id, row.round);
      const { attachmentIdsJson, extraRootsJson, ...rest } = row;
      reply({
        ...rest,
        ...(desktopReview && { returnAttemptId: currentReturnAttempt(row) }),
        requirePlanApproval: Boolean(row.requirePlanApproval),
        attachmentIds: attachmentIdsJson ? (JSON.parse(attachmentIdsJson) as string[]) : [],
        extraRoots: extraRootsJson ? (JSON.parse(extraRootsJson) as string[]) : [],
        modelChoice: execution?.modelChoice,
        modelName: execution?.modelSelection?.displayName,
        modelSource: execution?.modelSelection?.source
      });
    },
    "task.list": ({ params, remote, mobileReviewRows, reply }) => {
      const includeReviews = params.includeBotReview === true && !params.archived;
      const desktopReview = includeReviews && !remote;
      const limit = Number(params.limit || 50);
      const includeGroupTasks = params.includeGroupTasks === true;
      const rawRows = (params.archived ? daemonDb.listArchivedTasks(limit) : daemonDb.listTasks(limit)) as (TaskRow & {
        attachmentIdsJson?: string | null;
      })[];
      // 群聊派活任务归属群聊内「任务会话框」展示，默认不混入项目主会话列表
      const rows = includeGroupTasks ? rawRows : rawRows.filter((r) => !r.groupId);
      const reviews = includeReviews ? mobileReviewRows?.(rows,
        rawRows.length >= limit ? params.reviewLimit : undefined) : undefined;
      const tasks = rows.map((r) => {
        const execution = daemonDb.getTaskRound(r.id, r.round);
        const { attachmentIdsJson, extraRootsJson, ...rest } = r;
        return {
          ...rest,
          ...(reviews && { botReview: reviews.get(r.id) }),
          ...(desktopReview && { returnAttemptId: currentReturnAttempt(r) }),
          requirePlanApproval: Boolean(r.requirePlanApproval),
          attachmentIds: attachmentIdsJson ? (JSON.parse(attachmentIdsJson) as string[]) : [],
          extraRoots: extraRootsJson ? (JSON.parse(extraRootsJson) as string[]) : [],
          modelChoice: execution?.modelChoice,
          modelName: execution?.modelSelection?.displayName,
          modelSource: execution?.modelSelection?.source
        };
      });
      if (params.acceptRowDelta === true) {
        // 远控「快照 + 行增量」：不带该标志的旧客户端（桌面端 / CLI / 旧移动端）仍拿数组
        const result = buildTaskListSync({
          scope: params.archived ? "archived" : "active",
          rows: tasks,
          afterSnapshotId: typeof params.afterSnapshotId === "string" ? params.afterSnapshotId : undefined,
          store: this.host.taskSnapshots,
          now: Date.now()
        });
        reply(result);
      } else {
        reply(tasks);
      }
    },
    "task.archive": rpc => this.setArchived(rpc),
    "task.unarchive": rpc => this.setArchived(rpc),
    "task.rename": ({ params, reply }) => {
      const taskId = String(params.taskId || "");
      const task = daemonDb.getTask(taskId);
      if (!task) throw new Error(`任务不存在: ${taskId}`);
      const rawTitle = params.title === null ? "" : String(params.title ?? "").trim();
      if (rawTitle.length > 80) throw new Error("任务标题最多 80 个字符");
      const title = rawTitle || null;
      daemonDb.renameTask(taskId, title);
      historySync.poke();
      this.host.broadcast({ type: "task.renamed", taskId, title });
      reply({ taskId, title });
    },
    "task.recallTurn": ({ params, reply }) => {
      const result = this.recallTaskRound(String(params.taskId || ""), params.round);
      this.host.emit({ type: "memory.updated" });
      reply(result);
    },
    "task.setPlanApproval": ({ params, reply }) => {
      const taskId = String(params.taskId || "");
      const task = daemonDb.getTask(taskId);
      if (!task) throw new Error(`任务不存在: ${taskId}`);
      if (task.status === "running" || task.status === "queued" || this.tasks.state.isBusy(taskId)) {
        throw new Error("任务已经开始，计划批准开关将在下一轮生效；请在任务结束后修改");
      }
      const required = Boolean(params.required);
      if (!required && checkForTask(taskId)) throw new Error("GitHub 检查任务必须保留人工审批");
      daemonDb.setTaskPlanApproval(taskId, required);
      this.host.broadcast({ type: "task.plan_approval_changed", taskId, required });
      reply({ taskId, requirePlanApproval: required });
    },
    "task.events": ({ params, remote, reply }) => {
      // 移动端首屏 / 向前翻页：显式 tail 时返回最近一页；旧客户端仍走 sinceSeq 升序补拉
      if (params.tail !== undefined || params.beforeSeq !== undefined) {
        const taskId = String(params.taskId || "");
        if (!taskId) throw new Error("分页读取任务事件时必须提供 taskId");
        const page = daemonDb.getTaskEventPage({
          taskId,
          beforeSeq: params.beforeSeq === undefined ? undefined : Number(params.beforeSeq),
          limit: Number(params.limit || 200)
        });
        const result = remote
          ? { ...page, events: page.events.filter(({ event }) => event.type !== "task.artifact_created") }
          : page;
        reply({ ...result, checkpoint: readCheckpoint(taskId) });
        return;
      }
      // 断线续传：按全局 seq 补拉错过的事件；taskId 可选（不传则拉全部任务）
      const page = daemonDb.getTaskEventWindow({
        taskId: params.taskId ? String(params.taskId) : undefined,
        sinceSeq: Number(params.sinceSeq || 0),
        limit: Number(params.limit || 500)
      });
      reply({
        ...page,
        checkpoint: params.taskId ? readCheckpoint(String(params.taskId)) : undefined,
        events: remote ? page.events.filter(({ event }) => event.type !== "task.artifact_created") : page.events
      });
    }
  };

  private setArchived({ method, params, reply }: TaskRpcContext) {
    const taskId = String(params.taskId || "");
    const task = daemonDb.getTask(taskId);
    if (!task) throw new Error(`任务不存在: ${taskId}`);
    const archiving = method === "task.archive";
    if (archiving && (task.status === "running" || task.status === "queued" || this.tasks.state.isBusy(taskId))) {
      throw new Error("任务仍在执行或排队中，请先等它结束或取消后再归档");
    }
    // 归档时按设置清掉「已应用」的工作树目录（分支保留，可恢复）
    if (archiving && engineSettings.get().worktrees.deleteOnArchive && task.worktreePath && task.worktreeState === "applied") {
      try {
        removeWorktreeDir(repoRootOf(task.workspacePath), task.worktreePath);
      } catch (err) {
        console.error(`[Daemon] 归档清理工作树失败（任务 ${taskId}）: ${String(err)}`);
      }
    }
    const ok = daemonDb.setTaskArchived(taskId, archiving);
    if (ok) {
      historySync.poke();
      if (daemonDb.getProject(task.workspacePath)) this.host.emit({ type: "memory.updated" });
    }
    this.host.scheduleRowsChanged(taskId, archiving);
    reply({ taskId, archived: archiving, updated: ok });
  }
}
