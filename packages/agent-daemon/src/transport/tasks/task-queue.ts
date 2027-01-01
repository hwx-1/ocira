import { randomBytes, randomUUID } from "node:crypto";
import { type EngineSettings, simplifyTaskTitle } from "@myagent/protocol-sdk";
import { admissions } from "../../db/offline-inbox.js";
import { daemonDb, type TaskRow } from "../../db/sqlite.js";
import { distributedQueueWorker } from "../../system/distributed-queue.js";
import { resolveTaskWorkspace } from "../../system/task-workspace.js";
import { bindTaskWorkspace } from "../../system/task-workspace-lifecycle.js";
import { registerTaskProjects } from "./task-projects.js";
import { engineSettings } from "../../system/settings.js";
import { remoteManager } from "../../system/remote.js";
import type { TaskRoutes } from "./rpc.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";

export class TaskQueue {
  constructor(
    private readonly host: Pick<TaskHost, "broadcast" | "keepAwake" | "workerCurrentInstruction">,
    private readonly tasks: Pick<TaskRuntime, "lifecycle" | "state">
  ) {}

  /** 认领客户端 -> 其认领且尚未开跑的任务；断线时释放回共享队列 */
  private readonly queueClaims = new Map<object, Set<string>>();
  /** 本地任务 ID -> 分布式队列完成回调（结束时回报云端释放/完成租约） */
  private readonly distributedTaskCallbacks = new Map<string, (outcome: { status: "completed" | "failed" | "cancelled"; summary?: string; error?: string }) => void>();
  private leaseTimer?: NodeJS.Timeout;
  private autoDispatch = false;
  private slots = 0;

  completeDistributedTask(
    taskId: string,
    status: "completed" | "failed" | "cancelled",
    summary?: string,
    error?: string
  ) {
    const callback = this.distributedTaskCallbacks.get(taskId);
    if (!callback) return;
    this.distributedTaskCallbacks.delete(taskId);
    callback({ status, summary: summary?.slice(0, 4000), error });
  }

  initialize(settings: EngineSettings) {
    this.autoDispatch = settings.execution.queueAutoDispatch;
    this.slots = settings.execution.maxConcurrentTasks;
  }

  configure(settings: EngineSettings) {
    const dispatch = settings.execution.queueAutoDispatch &&
      (!this.autoDispatch || settings.execution.maxConcurrentTasks > this.slots);
    this.autoDispatch = settings.execution.queueAutoDispatch;
    this.slots = settings.execution.maxConcurrentTasks;
    this.tasks.state.taskSemaphore.setLimit(this.slots);
    // Defer one tick: avoid re-entry from engineSettings.get(), including during initialization.
    if (dispatch) queueMicrotask(() => {
      try { this.pumpQueue(); } catch (error) { console.error(`[Queue] 应用设置后派发失败: ${String(error)}`); }
    });
  }

  start() {
    // 绑定跨宿主分布式任务队列与租约守护（与本机 taskSemaphore 共享槽位，无空闲槽位不抢任务）
    distributedQueueWorker.bind({
      getCredentials: () => remoteManager.getHostCredentials(),
      getAvailableSlots: () => this.tasks.state.taskSemaphore.available,
      getActiveTaskCount: () => this.tasks.state.activeTasks.size,
      startLocalTask: ({ distributedTaskId, prompt, workspacePath, expertId, priority, onFinished }) => {
        const localTaskId = `task_${randomUUID().slice(0, 8)}`;
        daemonDb.createTask({
          id: localTaskId,
          prompt,
          workspacePath,
          status: "queued",
          priority,
          claimedBy: `distributed:${distributedTaskId}`,
          claimMode: "manual",
          expertId
        });
        this.distributedTaskCallbacks.set(localTaskId, onFinished);
        this.tasks.lifecycle.launchTask(localTaskId, prompt, workspacePath, expertId);
        return {
          localTaskId,
          abort: () => {
            const active = this.tasks.state.activeTasks.get(localTaskId);
            if (active && !active.controller.signal.aborted) {
              active.controller.abort();
            }
          }
        };
      }
    });
    remoteManager.onDistributedQueueWake(() => distributedQueueWorker.wake());
    // 本地 queued 租约到期周期回收（兼容未显式调用 task.release 的客户端）
    this.leaseTimer = setInterval(() => {
      const expired = daemonDb.reapExpiredLocalLeases();
      if (expired.length === 0) return;
      for (const item of expired) {
        const entry = this.tasks.state.activeTasks.get(item.id);
        if (entry && !entry.started) {
          this.tasks.state.activeTasks.delete(item.id);
          this.host.keepAwake.release();
        }
        for (const set of this.queueClaims.values()) set.delete(item.id);
        this.host.broadcast({
          type: "task.lease_expired",
          taskId: item.id,
          previousWorkerId: item.previousWorkerId,
          leaseEpoch: item.leaseEpoch
        });
      }
      this.pumpQueue();
    }, 10_000);
    this.leaseTimer.unref();
  }

  shutdown() {
    clearInterval(this.leaseTimer);
  }

  disconnect(connection: object) {
    // 认领客户端断线：尚未开跑的认领任务释放回共享队列，供其他 worker 认领；
    // 已开跑的任务由 daemon 持有执行权，不受客户端断线影响
    const claims = this.queueClaims.get(connection);
    if (claims) {
      this.queueClaims.delete(connection);
      for (const taskId of claims) {
        this.releaseUnstartedClaim(taskId, "认领客户端断线");
      }
      this.pumpQueue();
    }
  }

  /**
   * 共享队列派发泵：只要有空闲执行槽位，就按优先级原子认领 auto 模式积压任务并启动。
   * 触发点：入队 / 任务终态释放槽位 / 认领释放 / daemon 启动恢复。
   */
  pumpQueue() {
    if (!engineSettings.get().execution.queueAutoDispatch) return;
    while (this.tasks.state.taskSemaphore.available > 0) {
      const claimed = daemonDb.claimNextTask("auto", [...this.tasks.state.activeTasks.keys()], true);
      if (!claimed) break;
      this.host.broadcast({ type: "task.claimed", taskId: claimed.id, workerId: "auto" });
      this.launchQueuedTask(claimed);
    }
    if (this.tasks.state.taskSemaphore.available > 0) {
      distributedQueueWorker.wake();
    }
  }

  private launchQueuedTask(task: TaskRow) {
    if (task.workerId && !this.host.workerCurrentInstruction.has(task.workerId)) {
      const instruction = daemonDb.getRunningWorkerRound(task.workerId, task.round);
      if (instruction) this.host.workerCurrentInstruction.set(task.workerId, instruction.id);
    }
    const execution = daemonDb.getTaskRound(task.id, task.round);
    return this.tasks.lifecycle.launchTask(
      task.id, execution?.prompt ?? task.prompt, task.worktreePath ?? task.workspacePath,
      execution ? execution.expertId : task.expertId ?? undefined, execution?.modelSelection, task.round,
      execution?.attachmentIds ?? (task.attachmentIdsJson ? JSON.parse(task.attachmentIdsJson) as string[] : []),
      task.extraRootsJson ? JSON.parse(task.extraRootsJson) as string[] : []
    );
  }

  /**
   * 释放尚未开跑的认领回共享队列（worker 主动释放 / 认领客户端断线）。
   * 已开跑的任务由 daemon 持有执行权，返回 false。
   */
  private releaseUnstartedClaim(taskId: string, reason: string): boolean {
    const entry = this.tasks.state.activeTasks.get(taskId);
    if (entry?.started) return false;
    if (!daemonDb.releaseClaim(taskId)) return false;
    if (entry) {
      // 移出内存调度：等待中的 semaphore.acquire 触发时发现 entry 缺失会归还槽位。
      // 该路径不经过 finishTask，需在此归还防休眠引用
      this.tasks.state.activeTasks.delete(taskId);
      this.host.keepAwake.release();
    }
    this.host.broadcast({ type: "task.released", taskId, reason });
    return true;
  }

  readonly routes: TaskRoutes = {
    "task.enqueue": ({ params, connection, remote, reply }) => {
      // 入队不立即执行：auto 模式由派发泵在空闲槽位自动认领；manual 模式仅等 worker 显式认领
      const taskId = `task_${randomUUID().slice(0, 8)}`;
      const prompt = String(params.prompt || "").trim();
      if (!prompt) throw new Error("任务指令不能为空");
      const { workspace, isolation, extraRoots, project } = resolveTaskWorkspace(taskId, params);
      // 与 task.start 一致：主项目与附加目录登记为用户项目，重复登记幂等。
      registerTaskProjects(project ? [workspace, ...extraRoots] : [], this.host.broadcast, daemonDb);
      const priority = Math.max(0, Math.min(10, Number(params.priority ?? 0) || 0));
      const claimMode = params.claimMode === "manual" ? "manual" : "auto";
      const expertId = params.expertId ? String(params.expertId) : undefined;
      daemonDb.transaction(() => {
        daemonDb.createTask({
          id: taskId, prompt, title: simplifyTaskTitle(prompt) || undefined, workspacePath: workspace, isolation, extraRoots, status: "queued", priority, claimMode, expertId,
          ...(remote ? { execution: { prompt, rawPrompt: prompt, attachmentIds: [], expertId, disableDocumentOutput: true } } : {})
        });
        admissions.get(connection)?.accept({ taskId, status: "queued", priority, claimMode });
      });
      // 入队时记录仓库身份与成员绑定；工作树在认领/开跑物化后由 materializeTaskWorktree 补齐。
      if (isolation === "worktree") {
        bindTaskWorkspace(daemonDb.db, taskId);
      }
      this.host.broadcast({ type: "task.enqueued", taskId, prompt, priority, claimMode });
      this.pumpQueue();
      reply({ taskId, status: "queued", priority, claimMode, workspacePath: workspace, isolation, extraRoots });
    },
    "task.claim": ({ params, connection, reply }) => {
      // 认领即获得任务所有权；支持可选 leaseTtlMs 租约与单调 epoch；槽位满时先排队等待，断线/超时/释放则归还队列
      const workerId = String(params.workerId || "client");
      const targetId = params.taskId ? String(params.taskId) : undefined;
      const rawLeaseTtl = Number(params.leaseTtlMs ?? 0);
      const leaseTtlMs = Number.isFinite(rawLeaseTtl) && rawLeaseTtl >= 5_000
        ? Math.min(rawLeaseTtl, 300_000)
        : undefined;
      const leaseToken = leaseTtlMs ? randomBytes(24).toString("base64url") : undefined;
      const leaseOpts = leaseTtlMs ? { leaseToken, leaseTtlMs } : undefined;
      let claimed: TaskRow | undefined;
      if (targetId) {
        if (this.tasks.state.activeTasks.has(targetId)) {
          reply({ claimed: false, message: "任务已在调度中" });
          return;
        }
        claimed = daemonDb.claimTaskById(targetId, workerId, leaseOpts) ? daemonDb.getTask(targetId) : undefined;
      } else {
        claimed = daemonDb.claimNextTask(workerId, [...this.tasks.state.activeTasks.keys()], false, leaseOpts);
      }
      if (!claimed) {
        reply({ claimed: false, message: "队列中没有可认领的任务" });
      } else {
        let set = this.queueClaims.get(connection);
        if (!set) this.queueClaims.set(connection, (set = new Set()));
        set.add(claimed.id);
        this.host.broadcast({
          type: "task.claimed",
          taskId: claimed.id,
          workerId,
          ...(claimed.leaseEpoch ? { leaseEpoch: claimed.leaseEpoch } : {}),
          ...(claimed.leaseExpiresAt ? { leaseExpiresAt: claimed.leaseExpiresAt } : {})
        });
        const status = this.launchQueuedTask(claimed);
        reply({
            claimed: true,
            taskId: claimed.id,
            status,
            prompt: claimed.prompt,
            ...(leaseToken ? { leaseToken, leaseEpoch: claimed.leaseEpoch ?? 1, leaseExpiresAt: claimed.leaseExpiresAt } : {})
          });
      }
    },
    "task.renewLease": ({ params, reply }) => {
      const taskId = String(params.taskId || "");
      const leaseToken = String(params.leaseToken || "");
      const rawTtl = Number(params.leaseTtlMs ?? 30_000);
      const leaseTtlMs = Number.isFinite(rawTtl) ? Math.max(5_000, Math.min(rawTtl, 300_000)) : 30_000;
      if (!taskId || !leaseToken) {
        throw new Error("taskId 与 leaseToken 不能为空");
      }
      const renewed = daemonDb.renewTaskLease(taskId, leaseToken, leaseTtlMs);
      if (renewed.renewed && renewed.leaseExpiresAt) {
        const task = daemonDb.getTask(taskId);
        this.host.broadcast({
          type: "task.lease_renewed",
          taskId,
          workerId: task?.claimedBy ?? "client",
          leaseEpoch: renewed.leaseEpoch ?? 0,
          leaseExpiresAt: renewed.leaseExpiresAt
        });
      }
      reply(renewed);
    },
    "task.release": ({ params, reply }) => {
      const taskId = String(params.taskId || "");
      const released = this.releaseUnstartedClaim(taskId, "worker 主动释放");
      if (released) {
        for (const set of this.queueClaims.values()) set.delete(taskId);
        this.pumpQueue();
        reply({ released: true, taskId });
      } else {
        const task = daemonDb.getTask(taskId);
        const message = !task
          ? "任务不存在"
          : task.status !== "queued"
            ? "任务已开跑或已结束，无法释放回队列（运行中请用 task.cancel）"
            : "任务未被认领，无需释放";
        reply({ released: false, message });
      }
    },
    "queue.distributed.enqueue": async ({ params, reply }) => {
      const res = await distributedQueueWorker.enqueueTask(params);
      reply(res);
    },
    "queue.distributed.list": async ({ params, reply }) => {
      const tasks = await distributedQueueWorker.listTasks({
        status: typeof params.status === "string" ? params.status : undefined,
        limit: typeof params.limit === "number" ? params.limit : undefined
      });
      reply({ tasks });
    },
    "queue.distributed.claim": async ({ params, reply }) => {
      const creds = await remoteManager.getHostCredentials();
      if (!creds) throw new Error("尚未登录云账号或未注册宿主");
      const res = await distributedQueueWorker.claimOne(creds, {
        taskId: typeof params.taskId === "string" ? params.taskId : undefined,
        onlyAuto: false
      });
      reply(res);
    },
    "queue.distributed.release": async ({ params, reply }) => {
      const taskId = String(params.taskId || "");
      if (!taskId) throw new Error("taskId 不能为空");
      const res = await distributedQueueWorker.releaseTask(
        taskId,
        typeof params.reason === "string" ? params.reason : undefined
      );
      reply(res);
    },
    "queue.distributed.cancel": async ({ params, reply }) => {
      const taskId = String(params.taskId || "");
      if (!taskId) throw new Error("taskId 不能为空");
      const res = await distributedQueueWorker.cancelTask(taskId);
      reply(res);
    },
    "queue.distributed.status": ({ reply }) => {
      reply(distributedQueueWorker.status());
    }
  };
}
