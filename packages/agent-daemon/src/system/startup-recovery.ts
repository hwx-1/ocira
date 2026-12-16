import type { DaemonEvent } from "@myagent/protocol-sdk";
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
    const { taskId, approvalId, actionType, payload } = approval;
    const expired = { taskId, approvalId, reason: "daemon-restart" } as const;
    const event: DaemonEvent = actionType === "plan.review"
      ? { ...expired, type: "plan.review_expired", actionType, ...(typeof payload.round === "number" && { round: payload.round }) }
      : { ...expired, type: "approval.expired", actionType };
    daemonDb.appendTaskEvent(taskId, event);
  }

  for (const taskId of runningTaskIds) {
    daemonDb.appendTaskEvent(taskId, {
      type: "task.finished",
      taskId,
      status: "interrupted",
      reason: "daemon-restart"
    } satisfies DaemonEvent);
  }

  return { expiredApprovals: staleApprovals.length, interruptedTasks };
}
