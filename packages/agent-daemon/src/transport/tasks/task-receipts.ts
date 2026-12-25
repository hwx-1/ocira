import { daemonDb, type TaskRow } from "../../db/sqlite.js";
import { pendingAttemptId, prepareRecovery, settleAttempt, type TaskReceipt } from "../../system/task-settlement.js";
import { notifyDesktop } from "../../system/notify.js";
import { engineSettings } from "../../system/settings.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";

export class TaskReceipts {
  constructor(
    private readonly host: Pick<TaskHost,
      | "boardTaskView" | "broadcast" | "emit"
      | "emitWorkerStatus" | "groupTaskStartedNodes" | "hasOnlineClients" | "mailboxView"
      | "resolveWorkerWaiters" | "scheduleBoardAutoDispatch" | "workerCurrentInstruction"
    >,
    private readonly tasks: Pick<TaskRuntime, "followUps" | "runs" | "workers">
  ) {}

  private readonly receiptTimers = new Map<string, NodeJS.Timeout>();

  shutdown() {
    for (const timer of this.receiptTimers.values()) clearTimeout(timer);
    this.receiptTimers.clear();
  }

  /** Persisted outcomes are the only source of completion, including after retries. */
  private publishReceipt(receipt: TaskReceipt) {
    const { task, status, pending, notifications, worker, board, instructionId } = receipt;
    if (task.workerId && instructionId != null && this.host.workerCurrentInstruction.get(task.workerId) === instructionId) {
      this.host.workerCurrentInstruction.delete(task.workerId);
    }
    for (const event of notifications) this.host.emit(event);
    if (worker?.mailbox) this.host.emit({ type: "mailbox.message", message: this.host.mailboxView(worker.mailbox) });
    if (board) {
      for (const row of [board, ...receipt.children]) {
        this.host.emit({ type: "group.board.updated", groupId: row.groupId, task: this.host.boardTaskView(row) });
      }
    }
    for (const { event, seq } of pending) this.host.broadcast(event, seq);
    if (task.workerId) {
      this.host.emitWorkerStatus(task.workerId);
      this.host.resolveWorkerWaiters(task.workerId, "turn_complete");
    }
    if (worker?.runTask) {
      this.tasks.runs.emitRunTaskUpdate(worker.runTask);
      void this.tasks.runs.pumpRun(worker.runTask.run_id);
    }
    if (receipt.continueNext || status === "waiting_input") return;
    if (task.groupId && task.botId) {
      this.host.groupTaskStartedNodes.delete(task.id);
      this.host.scheduleBoardAutoDispatch(task.groupId, "board_task_settled");
    }
    if (!receipt.botRunId && engineSettings.get().notifications.onTaskComplete && status !== "cancelled" && !this.host.hasOnlineClients()) {
      const label = status === "completed" ? "已完成" : status === "interrupted" ? "需核对" : "执行失败";
      notifyDesktop("MyAgent 任务结束", `任务 ${task.id} ${label}，打开面板查看详情`);
    }
  }

  recordOutcome(task: TaskRow, options: Parameters<typeof settleAttempt>[1]) {
    let receipt: TaskReceipt | undefined;
    try {
      receipt = settleAttempt(task, options);
    } catch (err) {
      console.error(`[Daemon] 任务 ${task.id} 结算未落盘，暂停后续操作`, err);
      const attemptId = options.attemptId ?? pendingAttemptId(task.id);
      if (attemptId) this.retryReceipt(task.id, attemptId);
      return;
    }
    if (receipt) this.publishReceipt(receipt);
    return receipt;
  }

  /** Retry SQLite and read-only reconciliation, never a tool call or a Git mutation. */
  private retryReceipt(taskId: string, attemptId: string, count = 0) {
    if (this.receiptTimers.has(attemptId)) return;
    const timer = setTimeout(() => {
      this.receiptTimers.delete(attemptId);
      try {
        const task = daemonDb.getTask(taskId);
        if (!task) return;
        const receipt = prepareRecovery(task, attemptId)?.();
        if (!receipt) return;
        this.publishReceipt(receipt);
        if (receipt.status !== "completed" || receipt.unverifiable) return;
        if (task.workerId) void this.tasks.workers.continueWorkerInstructions(task.workerId);
        else if (receipt.continueNext) void this.tasks.followUps.continueQueuedFollowUp(taskId);
      } catch (err) {
        console.error(`[Daemon] 任务 ${taskId} 恢复写入失败`, err);
        this.retryReceipt(taskId, attemptId, count + 1);
      }
    }, Math.min(60_000, 500 * 2 ** count));
    timer.unref();
    this.receiptTimers.set(attemptId, timer);
  }
}
