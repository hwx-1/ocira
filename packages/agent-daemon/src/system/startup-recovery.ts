import type { DaemonEvent } from "@myagent/protocol-sdk";
import { daemonDb } from "../db/sqlite.js";
import { pendingRecoveryTasks, prepareRecovery } from "./task-settlement.js";
import { prepareApplicationRecovery } from "./worktree-delivery.js";

/** Only stranded executions and automation queues are interrupted. Shared queue jobs keep their place. */
export function recoverInterruptedTaskEvents() {
  const recoveries = pendingRecoveryTasks().map(task => prepareRecovery(task));
  const deliveries = prepareApplicationRecovery();
  return daemonDb.db.transaction(() => {
    for (const record of deliveries) record();
    const staleApprovals = daemonDb.expireStaleApprovalRecords();
    for (const approval of staleApprovals) {
      if (!approval.taskId || approval.taskId.startsWith("remote_")) continue;
      const { taskId, approvalId, actionType, payload } = approval;
      const expired = { taskId, approvalId, reason: "daemon-restart" } as const;
      const event: DaemonEvent = actionType === "plan.review"
        ? { ...expired, type: "plan.review_expired", actionType, ...(typeof payload.round === "number" && { round: payload.round }) }
        : { ...expired, type: "approval.expired", actionType };
      daemonDb.appendTaskEvent(taskId, event);
    }
    let interruptedTasks = 0, reconciledTasks = 0;
    for (const recover of recoveries) {
      const receipt = recover?.();
      if (receipt?.status === "interrupted") interruptedTasks++;
      else if (receipt) reconciledTasks++;
    }
    daemonDb.db.prepare("UPDATE tasks SET claimed_by = NULL, updated_at = ? WHERE status = 'queued' AND claimed_by IS NOT NULL").run(Date.now());
    return { expiredApprovals: staleApprovals.length, interruptedTasks, reconciledTasks };
  })();
}
