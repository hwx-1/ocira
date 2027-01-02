import { setTimeout as delay } from "node:timers/promises";
import type { CoreTool } from "ai";
import { classifyToolReceipt, type ToolLedgerEntry } from "../dependency-handoff.js";
import { matchesOperationTarget, nativeLaunchCommand, trackedTerminalJob, type TerminalObservation } from "../operation-evidence.js";

export type InspectTerminalJob = (taskId: string, jobId: string, signal?: AbortSignal, inspectLaunch?: boolean) => {
  id: string; taskId: string; command: string; status: string; exitCode: number | null; logTail?: string;
  nativeLaunchReady?: boolean;
  sandboxDenied?: boolean;
  denialCategory?: string;
  sandboxHint?: string;
} | undefined;

export interface NativeLaunchCheck { command: string; ready?: TerminalObservation }

type Job = NonNullable<ReturnType<InspectTerminalJob>>;
export interface ReconcileOptions {
  target?: string;
  checksOnly?: boolean;
  onWaiting?: (pending: number) => void;
  onSettled?: (job: Job) => void;
}

/** An explicit single check has no other work to schedule. Supply its actual
 * exit and log to the agent before it writes the answer. General work can
 * still overlap jobs and reconcile them at the node boundary. Both stages
 * spend the same wait budget and validate the same job identity. */
export function nodeTerminalJobs(taskId: string, inspect: InspectTerminalJob | undefined,
  signal: AbortSignal | undefined, waitMs: number, onWaiting: (pending: number) => void) {
  let remaining = waitMs;
  const reconcile = async (entries: ToolLedgerEntry[], launch?: NativeLaunchCheck, options?: ReconcileOptions) => {
    if (!inspect) return 0;
    const start = Date.now();
    try {
      return await reconcileTerminalJobs(taskId, entries, inspect, signal, remaining, launch, { ...options, onWaiting });
    } finally {
      remaining = Math.max(0, remaining - Math.max(0, Date.now() - start));
    }
  };
  function singleCheck(terminal: CoreTool, onSettled: () => void): CoreTool {
    const execute = terminal.execute;
    if (!execute || !inspect) return terminal;
    return { ...terminal, async execute(args, options) {
      const result = await execute(args, options);
      if (result?.status !== "running" || typeof result.jobId !== "string") return result;
      const entry = classifyToolReceipt("pty_execCommand", args.command, result);
      let observed: Job | undefined;
      await reconcile([entry], undefined, { checksOnly: true, onSettled: job => { observed = job; } });
      if (!observed) return result;
      onSettled();
      return {
        jobId: observed.id, status: observed.status, exitCode: observed.exitCode, output: observed.logTail ?? "",
        ...(observed.sandboxDenied && {
          sandboxDenied: true,
          ...(observed.denialCategory && { denialCategory: observed.denialCategory }),
          ...(observed.sandboxHint && { sandboxHint: observed.sandboxHint })
        })
      };
    } };
  }
  return { reconcile, singleCheck };
}

/** A list query, a lost last poll or an exhausted agent budget can leave the
 * node ledger behind the job manager. Reconcile only jobs launched here.
 * Update in place so finishing an older job cannot outrank a newer check. */
export async function reconcileTerminalJobs(
  taskId: string, entries: ToolLedgerEntry[], inspect: InspectTerminalJob,
  signal?: AbortSignal, waitMs = 0, launch?: NativeLaunchCheck,
  options?: ReconcileOptions
) {
  if (launch) delete launch.ready;
  const pending = new Map<string, number>();
  for (const [i, entry] of entries.entries()) {
    if (!entry.terminal || !trackedTerminalJob(entry.terminal)) continue;
    if (options?.target && !matchesOperationTarget(entry.terminal, options.target)) continue;
    if (options?.checksOnly && entry.evidence !== "validation-command") continue;
    if (entry.status === "pending") pending.set(entry.terminal.key, i);
    else pending.delete(entry.terminal.key);
  }
  let settled = 0;
  const end = Date.now() + waitMs;
  let nextUpdate = Date.now();
  while (pending.size) {
    signal?.throwIfAborted();
    for (const [key, i] of pending) {
      const tracked = trackedTerminalJob(entries[i].terminal!)!;
      const job = inspect(taskId, tracked.id, signal, !!launch);
      if (!job || job.taskId !== taskId || job.id !== tracked.id || !tracked.matches(job.command)) {
        pending.delete(key);
        continue;
      }
      if (launch && job.status === "running" && job.exitCode === null &&
          job.nativeLaunchReady && nativeLaunchCommand(job.command) === launch.command) {
        launch.ready = entries[i].terminal;
        pending.delete(key);
        continue;
      }
      if (job.status === "running" || job.status === "terminating") continue;
      pending.delete(key);
      if (!["completed", "failed", "killed", "interrupted", "exited"].includes(job.status)) continue;
      const receipt = classifyToolReceipt("job.status", job.id, job, job.command);
      if (receipt.status === "pending") continue;
      entries[i] = { ...receipt, toolName: entries[i].toolName };
      options?.onSettled?.(job);
      settled++;
    }
    const remaining = end - Date.now();
    if (!pending.size || remaining <= 0) break;
    if (Date.now() >= nextUpdate) {
      options?.onWaiting?.(pending.size);
      nextUpdate = Date.now() + 30_000;
    }
    await delay(Math.min(1_000, remaining), undefined, { signal });
  }
  return settled;
}
