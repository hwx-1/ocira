import { daemonDb } from "../db/sqlite.js";

/**
 * 进程重启后让失联任务/审批进入终局，并写入可回放事件。
 * 只处理 running（queued 积压仍可恢复）；远程电脑审批没有任务事件归属，不伪造任务时间线。
 */
export function recoverInterruptedTaskEvents(): { expiredApprovals: number; interruptedTasks: number } {
  const staleApprovals = daemonDb.expireStaleApprovalRecords();
  const runningTaskIds = daemonDb.listRunningTaskIds();
  const interruptedTasks = daemonDb.markRunningTasksInterrupted();

  for (const approval of staleApprovals) {
    if (!approval.taskId || approval.taskId.startsWith("remote_")) continue;
    daemonDb.appendTaskEvent(approval.taskId, {
      type: approval.actionType === "plan.review" ? "plan.review_expired" : "approval.expired",
      taskId: approval.taskId,
      approvalId: approval.approvalId,
      actionType: approval.actionType,
      reason: "daemon-restart",
      ...(approval.actionType === "plan.review" && typeof approval.payload.round === "number"
        ? { round: approval.payload.round }
        : {})
    });
  }

  for (const taskId of runningTaskIds) {
    daemonDb.appendTaskEvent(taskId, {
      type: "task.finished",
      taskId,
      status: "interrupted",
      reason: "daemon-restart"
    });
  }

  return { expiredApprovals: staleApprovals.length, interruptedTasks };
}
