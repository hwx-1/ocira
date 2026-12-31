import { setTimeout as delay } from "node:timers/promises";
import { classifyToolReceipt, type ToolLedgerEntry } from "../dependency-handoff.js";
import { trackedTerminalJob } from "../operation-evidence.js";

export type InspectTerminalJob = (taskId: string, jobId: string, signal?: AbortSignal) => {
  id: string; taskId: string; command: string; status: string; exitCode: number | null; logTail?: string;
} | undefined;

/** A list query, a lost last poll or an exhausted agent budget can leave the
 * node ledger behind the job manager. Reconcile only jobs launched here.
 * Update in place so finishing an older job cannot outrank a newer check. */
export async function reconcileTerminalJobs(
  taskId: string, entries: ToolLedgerEntry[], inspect: InspectTerminalJob,
  signal?: AbortSignal, waitMs = 0
) {
  const pending = new Map<string, number>();
  for (const [i, entry] of entries.entries()) {
    if (!entry.terminal || !trackedTerminalJob(entry.terminal)) continue;
    if (entry.status === "pending") pending.set(entry.terminal.key, i);
    else pending.delete(entry.terminal.key);
  }
  let settled = 0;
  const end = Date.now() + waitMs;
  while (pending.size) {
    signal?.throwIfAborted();
    for (const [key, i] of pending) {
      const tracked = trackedTerminalJob(entries[i].terminal!)!;
      const job = inspect(taskId, tracked.id, signal);
      if (!job || job.taskId !== taskId || job.id !== tracked.id || !tracked.matches(job.command)) {
        pending.delete(key);
        continue;
      }
      if (job.status === "running" || job.status === "terminating") continue;
      pending.delete(key);
      if (!["completed", "failed", "killed", "interrupted", "exited"].includes(job.status)) continue;
      const receipt = classifyToolReceipt("job.status", job.id, job, job.command);
      if (receipt.status === "pending") continue;
      entries[i] = { ...receipt, toolName: entries[i].toolName };
      settled++;
    }
    const remaining = end - Date.now();
    if (!pending.size || remaining <= 0) break;
    await delay(Math.min(400, remaining), undefined, { signal });
  }
  return settled;
}
