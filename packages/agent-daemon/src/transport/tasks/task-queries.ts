import { RemotePolicy } from "../../system/remote-policy.js";
import { gitTurnOutcome } from "@myagent/protocol-sdk";
import { gitTaskCommand } from "./git-turn.js";
import { commitTaskTurn, requireTaskTurn } from "./task-turn-target.js";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { modelPool } from "../../model-pool/gateway.js";
import { daemonDb, type TaskRow } from "../../db/sqlite.js";
import { visibleTaskTitle } from "../../db/tasks/records.js";
import { removeWorktreeDir, repoRootOf } from "../../sandbox/git-worktree.js";
import { readCheckpoint } from "../../system/task-checkpoint.js";
import { attachmentInfo } from "../../system/attachments.js";
import { historySync } from "../../system/history-sync.js";
import { engineSettings } from "../../system/settings.js";
import { buildTaskListSync, SnapshotStore } from "../../system/remote-sync.js";
import { checkForTask } from "../../system/github-check.js";
import { currentReturnAttempt } from "../../system/bot-review.js";
import type { TaskRpcContext, TaskRoutes } from "./rpc.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";

/** Desktop navigation and single-task reads must describe the same effective
 * Bot pin. Never turn an inherited pin into a user-selected manual route. */
function taskSummary(row: TaskRow) {
  const execution = daemonDb.getTaskRound(row.id, row.round);
  // Rehydrate only direct Git turns. A refreshed task list must not convert
  // an unexecuted approval into a successful push.
  const gitOutcome = row.status === "completed" && execution?.rawPrompt && gitTaskCommand(execution.rawPrompt, execution, row)
    ? gitTurnOutcome(daemonDb.lastInputEvent(row.id)?.gitOutcome) : undefined;
  const pin = execution?.modelSelection;
  const worker = row.groupId && row.workerId ? daemonDb.getWorker(row.workerId) : undefined;
  const { attachmentIdsJson, extraRootsJson, ...rest } = row;
  return {
    ...rest,
    ...(gitOutcome && { gitOutcome }),
    ...(worker?.released_at && { workerReleased: true }),
    title: row.prompt ? row.title : visibleTaskTitle(daemonDb.db, row.id, row.title),
    requirePlanApproval: Boolean(row.requirePlanApproval),
    attachmentIds: attachmentIdsJson ? (JSON.parse(attachmentIdsJson) as string[]) : [],
    extraRoots: extraRootsJson ? (JSON.parse(extraRootsJson) as string[]) : [],
    modelChoice: execution?.modelChoice,
    pinnedModelId: pin?.strict && execution?.modelChoice?.mode !== "manual"
      ? pin.endpointId ?? pin.preferredModelId ?? pin.logicalModelId : undefined,
    modelName: pin?.displayName,
    modelSource: pin?.source
  };
}

export class TaskQueries {
  private remoteSnapshots = new WeakMap<object, { key: string; store: SnapshotStore }>();

  private snapshots(connection: object, policy: RemotePolicy) {
    const key = JSON.stringify(policy.scope);
    const previous = this.remoteSnapshots.get(connection);
    if (previous?.key === key) return previous.store;
    const store = new SnapshotStore();
    this.remoteSnapshots.set(connection, { key, store });
    return store;
  }

  constructor(
    private readonly host: Pick<TaskHost,
      | "broadcast" | "emit" | "scheduleRowsChanged"
      | "taskSnapshots" | "collab"
    >,
    private readonly tasks: Pick<TaskRuntime, "state" | "dag" | "lifecycle">
  ) {}

  private async recallTaskRound(params: TaskRpcContext["params"]) {
    const { task, taskId, round, boundary } = requireTaskTurn(params);
    const active = this.tasks.state.activeTasks.get(taskId);
    if (active) {
      if (params.stopRunning !== true || params.expectedRound !== task.round ||
          params.attemptId !== active.attemptId) throw new Error("请先停止当前轮次");
      this.tasks.lifecycle.abortTaskRound(taskId, "task-recalled");
      for (let i = 0; i < 100 && this.tasks.state.activeTasks.get(taskId) === active; i++) await delay(50);
    }
    if (this.tasks.state.isBusy(taskId)) throw new Error("任务尚未停止，请稍后重试");
    const { event, seq } = commitTaskTurn(params, boundary, current =>
      daemonDb.recallTaskTurn(taskId, round, current.task.round, boundary, current.last));
    this.host.collab?.retireTaskPlans(taskId, round);
    this.tasks.dag.clearCollaborators(taskId);
    modelPool.clearContextSummaries();
    historySync.poke();
    this.host.broadcast(event, seq);
    this.host.scheduleRowsChanged(taskId);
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
      reply({
        ...taskSummary(row),
        ...(desktopReview && { returnAttemptId: currentReturnAttempt(row) })
      });
    },
    "task.list": ({ params, remote, connection, mobileReviewRows, reply }) => {
      const includeReviews = params.includeBotReview === true && !params.archived;
      const desktopReview = includeReviews && !remote;
      const limit = Number(params.limit || 50);
      // 先按会话范围过滤，再按最近活动时间截取列表。
      const includeGroupTasks = params.includeGroupTasks === true;
      const policy = remote ? new RemotePolicy() : undefined;
      const list = params.archived ? daemonDb.listArchivedTasks : daemonDb.listTasks;
      const rows = list(limit, includeGroupTasks,
        policy ? row => !policy.taskDenial(row) : undefined);
      const reviews = includeReviews ? mobileReviewRows?.(rows,
        rows.length >= limit ? params.reviewLimit : undefined) : undefined;
      const tasks = rows.map(r => ({
        ...taskSummary(r),
        ...(reviews && { botReview: reviews.get(r.id) }),
        ...(desktopReview && { returnAttemptId: currentReturnAttempt(r) })
      }));
      if (params.acceptRowDelta === true) {
        // 远控「快照 + 行增量」：不带该标志的旧客户端（桌面端 / CLI / 旧移动端）仍拿数组
        const result = buildTaskListSync({
          scope: params.archived ? "archived" : "active",
          rows: tasks,
          afterSnapshotId: typeof params.afterSnapshotId === "string" ? params.afterSnapshotId : undefined,
          store: policy ? this.snapshots(connection, policy) : this.host.taskSnapshots,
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
    "task.recallTurn": async ({ params, reply }) => {
      const result = await this.recallTaskRound(params);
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
      const policy = remote ? new RemotePolicy() : undefined;
      const visible = ({ event, taskId }: { event: Record<string, unknown>; taskId: string }) =>
        !policy || policy.taskEvent(event, taskId);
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
          ? { ...page, events: page.events.filter(visible) }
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
        // A global replay can end with an entirely recalled tail. Only advance
        // over it after exhausting the durable page in this same synchronous read.
        nextSinceSeq: remote && !params.taskId && !page.hasMore
          ? Math.max(page.nextSinceSeq, daemonDb.getMaxTaskEventSeq()) : page.nextSinceSeq,
        checkpoint: params.taskId ? readCheckpoint(String(params.taskId)) : undefined,
        events: remote ? page.events.filter(visible) : page.events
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
