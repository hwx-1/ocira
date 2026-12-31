import { createHash } from "node:crypto";
import type { TaskCheckReason, TaskCheckReceipt } from "@myagent/protocol-sdk";
import { isReadOnlyTool } from "./agent/receipts.js";
import { classifyToolReceipt, validationRunner } from "./dependency-handoff.js";
import { localCheck } from "./local-check.js";
import { snapshotWorkspace, type SnapshotFailureCode, type SnapshotOptions } from "./workspace-evidence.js";

export interface JobStatusProbe {
  status: string;
  exitCode: number | null;
}

export interface WorkspaceChecksOptions {
  inspectJob?: (jobId: string) => JobStatusProbe | undefined;
  snapshotOptions?: SnapshotOptions;
}

interface TrackedCheck {
  receipt: TaskCheckReceipt;
  local?: ReturnType<typeof localCheck>;
  started: number;
  seq: number;
  startedAtMutationSeq: number;
  baselineFailure?: SnapshotFailureCode;
}

const NON_MUTATING_OBSERVATION_TOOLS = new Set([
  "job.status",
  "job.output",
  "task.query",
  "worker.inbox",
  "worker.wait",
  "group.readSource"
]);

const EXPLORATORY_BLOCK_REASONS = new Set<TaskCheckReason>([
  "command_not_found",
  "permission_denied",
  "timeout",
  "rejected",
  "cancelled",
  "killed",
  "execution_error",
  "missing_exit_code"
]);

function isNonMutatingTool(name: string, isValidationCmd: boolean): boolean {
  if (isValidationCmd) return true;
  const normalized = name.replaceAll("_", ".");
  return isReadOnlyTool(name) || NON_MUTATING_OBSERVATION_TOOLS.has(normalized);
}

function classifyBlockedReason(obj: Record<string, unknown>, exitCode: number | undefined): TaskCheckReason {
  const statusLabel = String(obj.status ?? "");
  if (statusLabel === "rejected") return "rejected";
  if (statusLabel === "cancelled") return "cancelled";
  if (statusLabel === "killed" || statusLabel === "terminated" || statusLabel === "interrupted") return "killed";
  if (exitCode === 127) return "command_not_found";
  if (exitCode === 126) return "permission_denied";
  if (exitCode === -1) {
    if (typeof obj.output === "string" && obj.output.includes("[Timeout]")) return "timeout";
    return "execution_error";
  }
  if (exitCode === undefined) {
    return obj.isError || typeof obj.error === "string" ? "execution_error" : "missing_exit_code";
  }
  return "execution_error";
}

function snapshotFailureReason(code?: SnapshotFailureCode): TaskCheckReason {
  if (code === "limit_files" || code === "limit_bytes") return "snapshot_limit";
  if (code === "file_changed") return "snapshot_race";
  return "snapshot_failed";
}

/** One ledger per execution. Only real tool calls can add entries. An older job cannot replace a newer run. */
export class WorkspaceChecks {
  private latest = new Map<string, TrackedCheck>();
  private jobs = new Map<string, TrackedCheck>();
  private checkSeq = 0;
  private mutationSeq = 0;

  constructor(private roots: string[], private signal?: AbortSignal, private options?: WorkspaceChecksOptions) {}

  get size() { return this.latest.size; }

  private applyJobProbe(tracked: TrackedCheck, probe: JobStatusProbe, jobId: string) {
    const entry = tracked.receipt;
    if (probe.status === "running" || probe.status === "terminating") {
      entry.status = "pending";
      entry.reason = "still_running";
      return;
    }
    tracked.seq = ++this.checkSeq;
    const exit = typeof probe.exitCode === "number" && Number.isInteger(probe.exitCode) ? probe.exitCode : undefined;
    if (exit !== undefined) entry.exitCode = exit;
    if (probe.status === "completed" && exit === 0) {
      entry.status = "passed";
      delete entry.reason;
    } else if (probe.status === "failed" && exit !== undefined && exit !== -1 && exit !== 126 && exit !== 127) {
      entry.status = "failed";
      entry.reason = "command_failed";
    } else {
      entry.status = "blocked";
      entry.reason = probe.status === "killed" || probe.status === "interrupted" ? "killed" :
        exit === 127 ? "command_not_found" :
        exit === 126 ? "permission_denied" :
        exit === undefined ? "missing_exit_code" : "execution_error";
    }
    this.jobs.delete(jobId);
  }

  async observe<T>(name: string, args: Record<string, unknown>, execute: () => Promise<T>): Promise<T> {
    const normalized = name.replaceAll("_", ".");
    const command = normalized === "pty.execCommand" && typeof args?.command === "string" ? args.command.trim() : undefined;
    const runner = validationRunner(command);
    const local = command && runner ? localCheck(this.roots[0], command, args) : undefined;
    const mutates = !!local?.rewrites || !isNonMutatingTool(normalized, !!runner);
    if (mutates) this.mutationSeq++;

    let tracked = (normalized === "job.status" || normalized === "job.output") && typeof args?.jobId === "string"
      ? this.jobs.get(args.jobId) : undefined;
    if (command && runner) {
      const scope = [args.cwd, args.workdir, args.env, args.shell];
      const key = createHash("sha256").update(scope.some(Boolean) ? JSON.stringify([command, ...scope]) : command).digest("hex");
      const previous = this.latest.get(key);
      if (previous?.receipt.jobId) this.jobs.delete(previous.receipt.jobId);
      const receipt: TaskCheckReceipt = {
        key,
        runner,
        status: "pending",
        reason: "still_running"
      };
      const started = ++this.checkSeq;
      tracked = { receipt, seq: started, started, local,
        startedAtMutationSeq: this.mutationSeq };
      if (tracked.local) receipt.checkLabel = tracked.local.label;
      this.latest.set(key, tracked);
      const baseline = await snapshotWorkspace(this.roots, this.signal, this.options?.snapshotOptions);
      if (baseline.ok) receipt.digest = baseline.digest;
      else tracked.baselineFailure = baseline.reasonCode;
      this.signal?.throwIfAborted();
    }

    if (!tracked) {
      try {
        const result = await execute();
        // Also reconcile tracked background checks when job.status() is called without a specific jobId.
        if (normalized === "job.status" && this.jobs.size > 0 && result && typeof result === "object") {
          const jobs = (result as { jobs?: unknown }).jobs;
          if (Array.isArray(jobs)) {
            for (const item of jobs) {
              if (!item || typeof item !== "object") continue;
              const rec = item as { id?: unknown; jobId?: unknown; status?: unknown; exitCode?: unknown };
              const id = typeof rec.id === "string" ? rec.id : typeof rec.jobId === "string" ? rec.jobId : undefined;
              const jobTracked = id ? this.jobs.get(id) : undefined;
              if (jobTracked && typeof rec.status === "string") {
                this.applyJobProbe(jobTracked, {
                  status: rec.status,
                  exitCode: typeof rec.exitCode === "number" ? rec.exitCode : null
                }, id!);
              }
            }
          }
        }
        return result;
      } finally {
        if (mutates) this.mutationSeq++;
      }
    }

    const entry = tracked.receipt;
    try {
      const result = await execute();
      const obj = result && typeof result === "object" ? result as Record<string, unknown> : {};
      const receipt = classifyToolReceipt(normalized, command, obj);
      if (typeof obj.exitCode === "number" && Number.isInteger(obj.exitCode)) entry.exitCode = obj.exitCode;
      if (command && receipt.status === "pending" && typeof obj.jobId === "string") {
        entry.jobId = obj.jobId;
        this.jobs.set(obj.jobId, tracked);
      }
      if (receipt.status === "pending") {
        entry.status = "pending";
        entry.reason = "still_running";
      } else if (receipt.status === "rejected" || receipt.executionBlocked || entry.exitCode === undefined) {
        entry.status = "blocked";
        entry.reason = classifyBlockedReason(obj, entry.exitCode);
      } else if (receipt.status === "ok" && entry.exitCode === 0) {
        entry.status = "passed";
        delete entry.reason;
      } else {
        entry.status = "failed";
        entry.reason = "command_failed";
      }
      if (entry.status !== "pending") {
        tracked.seq = ++this.checkSeq;
        if (entry.jobId) this.jobs.delete(entry.jobId);
      }
      return result;
    } catch (err) {
      entry.status = "blocked";
      entry.reason = "execution_error";
      tracked.seq = ++this.checkSeq;
      throw err;
    } finally {
      if (mutates) this.mutationSeq++;
    }
  }

  async verify(): Promise<TaskCheckReceipt[]> {
    if (!this.size) return [];
    // Reconcile any still-pending background checks against live job state before snapshotting.
    if (this.options?.inspectJob) {
      for (const tracked of this.latest.values()) {
        const jobId = tracked.receipt.jobId;
        if (tracked.receipt.status === "pending" && jobId) {
          const probe = this.options.inspectJob(jobId);
          if (probe) this.applyJobProbe(tracked, probe, jobId);
        }
      }
    }
    const current = await snapshotWorkspace(this.roots, this.signal, this.options?.snapshotOptions);
    // A no-op write remains in the tool log but cannot serve as the required
    // verification for a restored draft. Keep changed, failed and pending runs.
    const resolved = [...this.latest.values()].map(tracked => {
      const entry = tracked.receipt;
      if (entry.status !== "passed") return { tracked, receipt: { ...entry } };
      if (current.ok && entry.digest) {
        if (current.digest === entry.digest) {
          const { reason: _r, superseded: _s, unhashedPass: _u, ...clean } = entry;
          return { tracked, receipt: { ...clean, status: "passed" as const } };
        }
        return { tracked, receipt: { ...entry, status: "stale" as const, reason: "files_changed" as const } };
      }
      if (this.mutationSeq > tracked.startedAtMutationSeq) {
        return { tracked, receipt: { ...entry, status: "stale" as const, reason: "files_changed" as const } };
      }
      const reason = snapshotFailureReason(!current.ok ? current.reasonCode : tracked.baselineFailure);
      return { tracked, receipt: { ...entry, status: "blocked" as const, reason, unhashedPass: true } };
    }).filter(({ tracked, receipt }) => !tracked.local?.formatOnly || receipt.status !== "passed");

    // An exploratory/environment-blocked command (e.g. exit 127 command_not_found, timeout, rejected)
    // that was followed by a passing check on the final workspace state is superseded.
    let latestPassedSeq = -1;
    const confirmed = new Map<string, number>();
    for (const { tracked, receipt } of resolved) {
      if (tracked.local && !tracked.local.rewrites && receipt.status === "passed" && receipt.digest && receipt.exitCode === 0) {
        for (const key of tracked.local.keys) {
          confirmed.set(key, Math.max(confirmed.get(key) ?? -1, tracked.started));
        }
      }
      if (receipt.status === "passed" || (receipt.status === "blocked" && receipt.unhashedPass)) {
        latestPassedSeq = Math.max(latestPassedSeq, tracked.seq);
      }
    }
    return resolved.map(({ tracked, receipt }) => {
      if (tracked.local && tracked.local.keys.every(key => (confirmed.get(key) ?? -1) > tracked.seq) &&
          (receipt.status === "stale" || !tracked.local.rewrites &&
            (receipt.status === "failed" || receipt.status === "blocked" && receipt.reason === "timeout"))) {
        return { ...receipt, superseded: true };
      }
      if (
        receipt.status === "blocked" &&
        !tracked.local?.rewrites &&
        !(tracked.local && receipt.reason === "timeout") &&
        !receipt.unhashedPass &&
        tracked.seq < latestPassedSeq &&
        receipt.reason &&
        EXPLORATORY_BLOCK_REASONS.has(receipt.reason)
      ) {
        return { ...receipt, superseded: true };
      }
      return receipt;
    });
  }
}
