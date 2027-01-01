import { redactProviderText } from "../../model-provider-runtime/protocol.js";
import { ReportedNodeFailure } from "../../orchestrator/dag-failure.js";
import { namedAgentOwner } from "../named-agent-runtime.js";
import { daemonDb } from "../../db/sqlite.js";
import { TurnTiming } from "../../context/turn-timing.js";
import type { TaskModelSelection } from "../../orchestrator/dag-engine.js";
import { reviewWorktree } from "../../sandbox/git-worktree.js";
import { beginAttempt } from "../../system/task-settlement.js";
import { decideQueuedFollowUps } from "../../system/follow-up-queue.js";
import { captureTaskMemories } from "../../system/memory-auto.js";
import { captureContribution, explicitMemoryRevision, canContributeTaskMemory } from "../../system/thread-memory.js";
import { historySync } from "../../system/history-sync.js";
import { checkForTask, validateCheckTask } from "../../system/github-check.js";
import { refreshTaskWorkspaceBinding } from "../../system/task-workspace-lifecycle.js";
import type { TaskRoutes } from "./rpc.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";

interface LaunchOptions {
  bypassQueue?: boolean;
  workspaceOwner?: string;
  collaboratorOwner?: string;
  guidanceOwner?: string;
  summaryOwner?: string;
  remember?: { round: number; text: string };
  memoryCandidate?: { revision: number; owner: string; projectCreatedAt: number };
}

export class TaskLifecycle {
  constructor(
    private readonly host: Pick<TaskHost,
      | "broadcast" | "completeMemoryCapture" | "jobManager"
      | "keepAwake" | "memoryCandidatesForOwner" | "publishTiming"
      | "scheduleAutoCapture" | "summaries" | "workerCurrentInstruction"
    >,
    private readonly tasks: Pick<TaskRuntime,
      | "approvals" | "followUps" | "preparation" | "queue" | "receipts" | "state" | "worktrees" | "workers"
    >
  ) {}

  /**
   * 统一的任务启动通道（首轮 task.start 与续跑 task.followUp 共用）：
   * 并发槽位排队 + 取消控制器 + 防休眠 + 与 WS 连接脱钩的后台执行。
   */
  launchTask(
    taskId: string,
    prompt: string,
    executionRoot: string,
    expertId?: string,
    modelSelection?: TaskModelSelection,
    round = 1,
    attachmentIds: string[] = [],
    extraRoots: string[] = [],
    options?: LaunchOptions
  ): "queued" | "accepted" {
    const controller = new AbortController();
    const trace = new TurnTiming();
    const task = daemonDb.getTask(taskId);
    const workerId = task?.workerId;
    // Require both live desktop dispatch and matching round metadata. A saved
    // round or a Bot id alone must not upgrade remote, shared or automated work.
    const delegationOwner = namedAgentOwner();
    const collaboratorOwner = options?.collaboratorOwner ?? options?.guidanceOwner;
    const localWorkspace = Boolean((options?.workspaceOwner ?? collaboratorOwner) === delegationOwner && task && task.round === round &&
      !task.archivedAt && !task.parentTaskId && !task.untrustedEvent &&
      historySync.canUseTask(task.id, task.createdAt) && daemonDb.getTaskRound(taskId, round)?.desktopOwner === delegationOwner);
    const externalOutput = localWorkspace && collaboratorOwner === delegationOwner && !task?.botId && !task?.groupId && !task?.workerId;
    const attemptId = beginAttempt(taskId, round, workerId ? this.host.workerCurrentInstruction.get(workerId) : undefined,
      options?.guidanceOwner);
    const explicitRevision = options?.remember ? explicitMemoryRevision({ kind: "task", id: taskId }) : undefined;
    const acceptedMemory = options?.remember && explicitRevision !== undefined
      ? { ...options.remember, revision: explicitRevision } : undefined;
    this.tasks.state.activeTasks.set(taskId, { controller, attemptId, started: false, delegationOwner, guidanceOwner: options?.guidanceOwner,
      collaboratorOwner, localWorkspace, externalOutput,
      canSettleMemory: options?.summaryOwner || options?.memoryCandidate
        ? captureContribution({ kind: "task", id: taskId }) : undefined,
      canSaveExplicit: acceptedMemory ? captureContribution({ kind: "task", id: taskId }, true) : undefined,
      summaryOwner: options?.summaryOwner, remember: acceptedMemory, memoryCandidate: options?.memoryCandidate });
    const bypassQueue = options?.bypassQueue === true;
    const willQueue = !bypassQueue && this.tasks.state.taskSemaphore.available <= 0;
    daemonDb.updateTaskStatus(taskId, willQueue ? "queued" : "running");
    if (willQueue) {
      this.host.broadcast({ type: "task.queued", taskId, position: this.tasks.state.taskSemaphore.queueLength + 1 });
    }

    // 排队和执行期间持有防休眠引用，工作流完全停下等待用户时暂时归还。
    this.host.keepAwake.acquire();
    const acquireSlot = bypassQueue ? Promise.resolve() : this.tasks.state.taskSemaphore.acquire();
    // 任务执行与 WS 连接完全脱钩：客户端断开不影响 DAG 推进
    void acquireSlot.then(async () => {
      const entry = this.tasks.state.activeTasks.get(taskId);
      if (entry?.controller !== controller) {
        // 排队期间已被取消/释放并移出任务表：归还槽位并继续派发积压
        if (!bypassQueue) {
          this.tasks.state.taskSemaphore.release();
          this.tasks.queue.pumpQueue();
        }
        return;
      }
      trace.mark("queueMs");
      entry.started = true;
      let ownsSlot = !bypassQueue;
      // Waiting for a human after a branch failure must not starve unrelated tasks.
      // Keep the attempt and its approval context, rejoin the same FIFO on resume.
      if (ownsSlot && entry.localWorkspace) entry.workflowIdle = async wait => {
        ownsSlot = false;
        entry.workflowParked = true;
        this.host.keepAwake.release();
        this.tasks.state.taskSemaphore.release();
        this.tasks.queue.pumpQueue();
        await wait();
        await this.tasks.state.taskSemaphore.acquire(controller.signal);
        ownsSlot = true;
        controller.signal.throwIfAborted();
        entry.workflowParked = false;
        this.host.keepAwake.acquire();
      };
      daemonDb.updateTaskStatus(taskId, "running");
      this.host.broadcast({ type: "task.started", taskId, round, attemptId: entry.attemptId });

      const run = () => this.tasks.preparation.run({
        entry, trace, taskId, round, prompt, executionRoot, expertId, modelSelection, attachmentIds, extraRoots
      });
      // Failure reports need the same revision history as successful deliveries.
      // A diagnostic snapshot must neither initiate a commit nor replace the
      // original failure if the workspace is already unavailable.
      const captureChecks = async (delivering: boolean) => {
        if (!entry.checks?.size || entry.verified || controller.signal.aborted) return;
        if (!delivering && entry.checksForMemoryOnly) return;
        if (delivering) {
          if (entry.postFailed && !entry.checksForMemoryOnly) throw new Error("任务结束钩子失败，未通过验收");
          const task = daemonDb.getTask(taskId)!;
          if (task.worktreeState === "active") entry.checkedRevision = reviewWorktree(this.tasks.worktrees.worktreeInfoOf(task));
        }
        const checks = delivering && entry.postFailed ? [] : await entry.checks.verify().catch(error => {
          if (delivering && !entry.checksForMemoryOnly) throw error;
          return [];
        });
        // Optional memory observations cannot turn a successful task into a failure.
        entry.verified = entry.checksForMemoryOnly && checks.some(check => !check.superseded && check.status !== "passed") ? [] : checks;
      };
      return trace.run(run)
        .then(async (result) => {
          if (this.tasks.state.activeTasks.get(taskId) !== entry) return;
          const reported = result ?? entry.reported;
          let status = controller.signal.aborted ? "cancelled" as const : reported === "waiting_input" ? "waiting_input" as const
            : reported === "completed" && entry.reported !== "failed" ? "completed" as const : "failed" as const;
          if ((status === "completed" || status === "failed") && entry.checks?.size) {
            await captureChecks(status === "completed");
            if (this.tasks.state.activeTasks.get(taskId) !== entry) return;
            if (controller.signal.aborted) status = "cancelled";
          }
          if (status === "completed" && checkForTask(taskId)) {
            await validateCheckTask(taskId);
            if (this.tasks.state.activeTasks.get(taskId) !== entry) return;
            if (controller.signal.aborted) status = "cancelled";
          }
          if (status === "completed" && entry.finishReview && entry.delegationOwner === namedAgentOwner()) {
            await entry.finishReview({ taskId, round, turnId: entry.attemptId, owner: entry.delegationOwner });
            if (this.tasks.state.activeTasks.get(taskId) !== entry) return;
            if (controller.signal.aborted) status = "cancelled";
          }
          const settled = this.finishTask(taskId, status);
          this.host.publishTiming("task", trace, settled === "completed" ? "done"
            : settled === "waiting_input" ? "waiting" : settled === "cancelled" ? "cancelled" : "error");
        })
        .catch(async (err) => {
          if (this.tasks.state.activeTasks.get(taskId) !== entry) return;
          await captureChecks(false);
          if (this.tasks.state.activeTasks.get(taskId) !== entry) return;
          this.host.publishTiming("task", trace, controller.signal.aborted ? "cancelled" : "error");
          if (controller.signal.aborted) {
            this.finishTask(taskId, "cancelled");
          } else {
            console.error(`[Daemon] 任务 ${taskId} 异常: ${String(err)}`);
            const detail = err instanceof ReportedNodeFailure ? err.failure.summary
              : err instanceof Error ? err.message : String(err);
            this.finishTask(taskId, "failed", redactProviderText(detail).slice(0, 600));
          }
        })
        .finally(() => {
          entry.botMcp?.close();
          const ownsAttempt = this.tasks.state.activeTasks.get(taskId) === entry;
          if (ownsAttempt) {
            this.tasks.state.activeTasks.delete(taskId);
            this.tasks.state.taskDocuments.delete(taskId);
          }
          if (ownsSlot) {
            this.tasks.state.taskSemaphore.release();
            // 槽位空出后立即尝试派发共享队列中的积压任务
            this.tasks.queue.pumpQueue();
          }
          // 排队中的追问：清场之后起下一轮（必须在 activeTasks 清理之后，否则新轮次会被旧 finally 误删）
          // worker 任务改由 worker 指令队列续跑（指令可被覆盖，普通追问队列不可）
          const settled = daemonDb.getTask(taskId);
          // Neither the backlog nor a worker release is an answer from the user.
          if (!ownsAttempt || !settled || settled.status === "waiting_input" || settled.status === "running" ||
              settled.status === "queued" || settled.status === "interrupted") return;
          if (settled?.workerId) void this.tasks.workers.continueWorkerInstructions(settled.workerId);
          else void this.tasks.followUps.continueQueuedFollowUp(taskId);
        });
    });
    return willQueue ? "queued" : "accepted";
  }

  finishTask(taskId: string, status: "completed" | "failed" | "cancelled" | "waiting_input", failureReason?: string) {
    const task = daemonDb.getTask(taskId);
    const active = this.tasks.state.activeTasks.get(taskId);
    if (!task || (task.status !== "running" && task.status !== "queued")) return;
    const decision = decideQueuedFollowUps({
      roundStarted: active?.started === true,
      queuedCount: daemonDb.countQueuedFollowUps(taskId)
    });
    const instructionId = task.workerId ? this.host.workerCurrentInstruction.get(task.workerId) : undefined;
    const replaced = instructionId != null && daemonDb.getWorkerInstruction(instructionId)?.state === "overridden";
    // 任务收尾：同步工作区绑定状态（终态/失败不删除工作树与分支）。
    try {
      refreshTaskWorkspaceBinding(daemonDb.db, taskId);
    } catch (error) {
      console.error(`[Daemon] 刷新任务工作区绑定失败 (${taskId}): ${String(error)}`);
    }
    const receipt = this.tasks.receipts.recordOutcome(task, {
      status, attemptId: active?.attemptId, instructionId, commit: active?.preparationStarted,
      fileBaseline: active?.fileBaseline,
      error: status === "failed" ? failureReason : undefined,
      failure: status === "failed" ? active?.failure : undefined,
      executionStop: active?.executionStop,
      executionTelemetry: active?.executionTelemetry,
      transcript: active?.transcript, checks: active?.verified, checkedRevision: active?.checkedRevision,
      input: status === "waiting_input" && active?.input?.round === task.round ? active.input : undefined,
      discardQueued: decision.discardQueued,
      continueNext: (decision.continueNext && status !== "waiting_input") || replaced
    });
    if (!active?.workflowParked) this.host.keepAwake.release();
    if (status !== "waiting_input") {
      const outcome = receipt?.status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed";
      this.tasks.queue.completeDistributedTask(taskId, outcome, receipt?.finalAnswer, receipt?.error ?? failureReason);
    }
    if (receipt?.status === "completed" && !receipt.unverifiable && !receipt.continueNext && active?.remember && active.canSaveExplicit?.()) {
      const { round, text: rawUserMessage, revision } = active.remember;
      let explicitSaved = 0;
      this.host.completeMemoryCapture(() => {
        explicitSaved = captureTaskMemories({ taskId, round, rawUserMessage, revision });
        return explicitSaved;
      });
      if (explicitSaved === 0) {
        this.host.scheduleAutoCapture?.({
          threadKind: "task",
          threadId: taskId,
          turnId: String(round),
          userMessage: rawUserMessage,
          assistantReply: receipt.finalAnswer,
          projectPath: task.workspacePath,
          botId: task.botId ?? undefined,
          canSave: active.canSaveExplicit
        });
      }
    }
    const capture = active?.memoryCandidate;
    const summaryOwner = active?.summaryOwner;
    if (receipt?.status === "completed" && !receipt.unverifiable && !receipt.continueNext && summaryOwner && active.canSettleMemory?.()) {
      this.host.completeMemoryCapture(() => {
        this.host.summaries?.attest({ kind: "task", id: taskId }, summaryOwner, task.round, active.attemptId);
        return 0;
      });
    }
    if (receipt?.status === "completed" && !receipt.unverifiable && !receipt.continueNext
        && active?.verified?.some(check => check.status === "passed") && capture && active.canSettleMemory?.()) {
      this.host.completeMemoryCapture(() => this.host.memoryCandidatesForOwner().stage({
        owner: capture.owner, taskId, round: task.round, attemptId: active.attemptId,
        projectCreatedAt: capture.projectCreatedAt,
        canContribute: () => !!active.canSettleMemory?.() && capture.owner === namedAgentOwner()
          && historySync.canUseTask(taskId, task.createdAt) && canContributeTaskMemory(taskId, capture.revision)
      }));
    }
    return receipt?.status;
  }

  private cancelWaitingTask(taskId: string, actor: "owner" | "client") {
    const target = daemonDb.getTask(taskId);
    if (target?.status !== "waiting_input") return;
    if (target.workerId) this.tasks.workers.stopWorker(target.workerId, { reason: "task.cancel", actor });
    this.tasks.receipts.recordOutcome(target, { status: "cancelled", discardQueued: true });
    this.host.broadcast({ type: "task.follow_ups_changed", taskId, reason: "deleted" });
  }

  /** Bot 运行取消：走与 task.cancel 相同的 worker 停止/审批拒绝路径，不经过 WS 响应对象。 */
  cancelBotTask(taskId: string) {
    const task = daemonDb.getTask(taskId);
    if (task?.status === "waiting_input") return this.cancelWaitingTask(taskId, "owner");
    if (task?.workerId) {
      this.tasks.workers.stopWorker(task.workerId, { reason: "bot-run-cancel", actor: "owner" });
      return;
    }
    const entry = this.tasks.state.activeTasks.get(taskId);
    if (entry) entry.controller.abort();
    this.tasks.approvals.rejectTask(taskId, "bot-run-cancelled");
    if (task?.status === "queued" && !entry) {
      this.tasks.receipts.recordOutcome(task, { status: "cancelled", discardQueued: true });
    }
  }

  /**
   * 打断当前回合：取消模型回合 + 在跑的工具调用与前台命令 + 该任务名下挂起审批 + 后台 job。
   * 返回是否真的打断了一个进行中的回合。
   */
  abortTaskRound(taskId: string, reason = "worker-interrupt"): boolean {
    const entry = this.tasks.state.activeTasks.get(taskId);
    let interrupted = false;
    if (entry) {
      entry.controller.abort();
      interrupted = true;
      if (!entry.started) {
        // 仍在等槽位：立即终结，不占用执行槽位
        this.tasks.state.activeTasks.delete(taskId);
        this.finishTask(taskId, "cancelled");
      }
    }
    this.tasks.approvals.rejectTask(taskId, reason);
    for (const job of daemonDb.listJobs(taskId)) {
      if (job.status === "running" || job.status === "terminating") this.host.jobManager.kill(job.id);
    }
    return interrupted;
  }

  readonly routes: TaskRoutes = {
    "task.cancel": ({ params, reply }) => {
      const taskId = String(params.taskId || "");
      const cancelTarget = daemonDb.getTask(taskId);
      // The cancel button belongs to one question only; never interrupt a newer round.
      if (params.inputKey !== undefined) this.tasks.followUps.requirePendingInput(taskId, params.inputKey);
      if (cancelTarget?.status === "waiting_input") {
        this.cancelWaitingTask(taskId, "client");
        reply({ cancelled: true, taskId });
        return;
      }
      if (cancelTarget?.workerId) {
        // worker 任务：取消 = 停止 worker（取消排队指令 + 打断当前回合；worktree 保留供审阅）
        const stopped = this.tasks.workers.stopWorker(cancelTarget.workerId, { reason: "task.cancel", actor: "client" });
        reply({ ...stopped, cancelled: true, taskId });
        return;
      }
      const entry = this.tasks.state.activeTasks.get(taskId);
      const resuming = this.tasks.state.resumingFollowUps.get(taskId);
      if (resuming) resuming.cancelled = true;
      if (!entry) {
        // 共享队列中尚未派发的积压任务也可以直接取消
        const task = daemonDb.getTask(taskId);
        if (task && (task.status === "queued" || task.status === "waiting_input" || resuming)) {
          this.tasks.receipts.recordOutcome(task, { status: "cancelled", discardQueued: true, betweenRounds: !!resuming });
          reply({ cancelled: true, taskId });
        } else {
          reply({ cancelled: false, message: "任务不在运行或排队中（可能已结束）" });
        }
      } else {
        entry.controller.abort();
        // 该任务名下仍在挂起的审批全部自动拒绝，避免僵尸审批
        this.tasks.approvals.rejectTask(taskId, "task-cancelled");
        if (!entry.started) {
          // 排队中：立即终结，不占用执行槽位
          this.tasks.state.activeTasks.delete(taskId);
          this.finishTask(taskId, "cancelled");
        }
        reply({ cancelled: true, taskId });
      }
    }
  };
}
