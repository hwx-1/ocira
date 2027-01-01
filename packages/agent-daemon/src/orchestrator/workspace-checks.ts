import type { TaskCheckReason, TaskCheckReceipt } from "@myagent/protocol-sdk";
import { isSafeReadOnlyCommand } from "../sandbox/command-policy.js";
import { isReadOnlyTool } from "./agent/receipts.js";
import { localCheck } from "./local-check.js";
import { commandOutcome } from "../terminal/command-outcome.js";
import { analyzeValidationCommand, validationKey, type ValidationCommand } from "../terminal/validation-command.js";
import { snapshotWorkspace, type SnapshotFailureCode, type SnapshotOptions } from "./workspace-evidence.js";

export interface JobStatusProbe {
  command?: string;
  status: string;
  exitCode: number | null;
}

export interface WorkspaceChecksOptions {
  inspectJob?: (jobId: string) => JobStatusProbe | undefined;
  snapshotOptions?: SnapshotOptions;
}

export interface CheckInvocation {
  command: string;
  readOnly?: true;
}

interface TrackedCheck extends CheckInvocation {
  receipt: TaskCheckReceipt;
  keys: string[];
  rewrites: boolean;
  rewriteOnly: boolean;
  started: number;
  finished?: number;
  binding?: Promise<void>;
  generation: number;
  overlappingWrite: boolean;
  snapshotFailure?: SnapshotFailureCode;
}

const NON_MUTATING_OBSERVATION_TOOLS = new Set([
  "job.status",
  "job.output",
  "task.query",
  "worker.inbox",
  "worker.wait",
  "group.readSource"
]);

function snapshotFailureReason(code?: SnapshotFailureCode): TaskCheckReason {
  if (code === "limit_files" || code === "limit_bytes") return "snapshot_limit";
  if (code === "file_changed") return "snapshot_race";
  return "snapshot_failed";
}

type Snapshot = Awaited<ReturnType<typeof snapshotWorkspace>>;

function project(check: TrackedCheck, current: Snapshot, generation: number): TaskCheckReceipt {
  const receipt = { ...check.receipt };
  if (receipt.status !== "passed") return receipt;
  const changed = current.ok && receipt.digest
    ? current.digest !== receipt.digest
    : check.generation !== generation;
  if (check.overlappingWrite || changed) return { ...receipt, status: "stale", reason: "files_changed" };
  if (!current.ok || !receipt.digest) {
    const reason = snapshotFailureReason(!current.ok ? current.reasonCode : check.snapshotFailure);
    return { ...receipt, status: "blocked", reason, unhashedPass: true };
  }
  return receipt;
}

/** Projection is deliberately reversible. A later edit invalidates all previous
 * passes, including any history they had retired. Only an exit-0 observation
 * bound to the current bytes can retire a different revision. */
function projectRevision(checks: TrackedCheck[], current: Snapshot, generation: number) {
  const rows = checks.filter(c => !(c.rewriteOnly && c.receipt.status === "passed"))
    .map(check => ({ check, receipt: project(check, current, generation) }));
  const passed = new Map<string, number>();
  let latestPass = -1;
  for (const { check, receipt } of rows) {
    if (receipt.status !== "passed") continue;
    latestPass = Math.max(latestPass, check.started);
    for (const key of check.keys) passed.set(key, Math.max(passed.get(key) ?? -1, check.started));
  }
  return rows.map(({ check, receipt }) => {
    if (receipt.status === "passed" || receipt.status === "pending" || latestPass < 0) return receipt;
    const prior = current.ok && receipt.digest && receipt.digest !== current.digest;
    const later = latestPass > (check.finished ?? Infinity);
    // A successful rewrite followed by checks needs only those checks on a
    // later stable revision. A failed rewrite has no such proof.
    const rerun = (!check.rewrites || receipt.status === "stale") && check.keys.length > 0 &&
      check.keys.every(key => (passed.get(key) ?? -1) > (check.finished ?? Infinity));
    // Do not claim another suite passed. Preserve its failure and mark only
    // its relevance to settlement. A failure on these same bytes still matters.
    if (prior && (receipt.status === "failed" || receipt.status === "stale" || receipt.reason === "timeout")) {
      receipt.superseded = true;
    } else if (rerun || (later && !check.rewriteOnly && receipt.status === "blocked" && !receipt.unhashedPass &&
        (receipt.reason === "timeout" || receipt.reason === "command_not_found" ||
          receipt.reason === "execution_error" || receipt.reason === "missing_exit_code"))) {
      receipt.superseded = true;
    }
    return receipt;
  });
}

/** One attempt owns the raw invocations. Only a redacted projection crosses
 * the event/checkpoint boundary. Every terminal path (foreground, job poll,
 * job list and host reconciliation) uses the same finalization transition. */
export class WorkspaceChecks {
  private readonly checks: TrackedCheck[] = [];
  private readonly jobs = new Map<string, TrackedCheck>();
  private sequence = 0;
  private generation = 0;
  private writers = 0;

  constructor(private roots: string[], private signal?: AbortSignal, private options?: WorkspaceChecksOptions) {}

  get size() { return this.checks.length; }

  invocationFor(key: string): CheckInvocation | undefined {
    const check = this.checks.find(c => c.receipt.key === key && c.finished !== undefined);
    return check && { command: check.command, ...(check.readOnly && { readOnly: true }) };
  }

  private snapshot() {
    return snapshotWorkspace(this.roots, this.signal, this.options?.snapshotOptions);
  }

  private start(command: string, parsed: ValidationCommand, args: Record<string, unknown>): TrackedCheck {
    const key = validationKey(command, args);
    const local = localCheck(this.roots[0], parsed, args);
    const check: TrackedCheck = {
      command, ...(args.readOnly === true && { readOnly: true }), started: ++this.sequence, generation: this.generation,
      overlappingWrite: this.writers > (parsed.rewrites ? 1 : 0) || [...this.jobs.values()].some(job => job.rewrites),
      rewrites: parsed.rewrites, rewriteOnly: parsed.rewriteOnly,
      keys: local?.keys ?? (parsed.scoped ? [key] : parsed.checks.map(part => validationKey(part, args))),
      receipt: { key, runner: parsed.runner, status: "pending", reason: "still_running",
        ...(local && { checkLabel: local.label }) }
    };
    // Never discard a live job when another invocation has the same argv.
    const prior = this.checks.findIndex(c => c.receipt.key === key && c.finished !== undefined);
    if (prior < 0) this.checks.push(check);
    else this.checks[prior] = check;
    return check;
  }

  private async finish(check: TrackedCheck, result: Record<string, unknown>) {
    if (check.finished !== undefined) return check.binding;
    const outcome = commandOutcome(result);
    if (outcome.status === "pending") {
      if (typeof result.jobId === "string") {
        check.receipt.jobId = result.jobId;
        this.jobs.set(result.jobId, check);
      }
      return;
    }
    // Publish status and digest together. A simultaneous host reconciliation
    // must never see the gap between receiving exit 0 and hashing the files.
    const receipt: TaskCheckReceipt = { ...check.receipt, ...outcome };
    if (!outcome.reason) delete receipt.reason;
    if (receipt.jobId) this.jobs.delete(receipt.jobId);
    check.finished = ++this.sequence;
    // A rewrite alone is an edit, never verification, even without package.json.
    if (check.rewriteOnly && receipt.status === "passed") {
      check.receipt = receipt;
      return;
    }
    check.binding = this.snapshot().then(after => {
      check.overlappingWrite ||= check.generation !== this.generation;
      if (after.ok && !check.overlappingWrite) receipt.digest = after.digest;
      else if (!after.ok) check.snapshotFailure = after.reasonCode;
      check.receipt = receipt;
    });
    try { await check.binding; }
    finally { delete check.binding; }
  }

  private async poll(id: string, value: unknown) {
    const check = this.jobs.get(id);
    if (!check || !value || typeof value !== "object") return;
    const probe = value as Record<string, unknown>;
    if (probe.id !== undefined && probe.id !== id || probe.jobId !== undefined && probe.jobId !== id ||
        typeof probe.command === "string" && probe.command.trim() !== check.command) return;
    if (probe.status !== undefined && !["completed", "failed", "killed", "interrupted", "exited"].includes(String(probe.status))) return;
    if (probe.exitCode == null && !["killed", "interrupted"].includes(String(probe.status))) return;
    await this.finish(check, probe);
  }

  /** The host notifies us after persisting an exit. The job must be owned by
   * this attempt and its status comes from the task-scoped host lookup. */
  async jobFinished(id: string) {
    if (this.jobs.has(id) && this.options?.inspectJob) await this.poll(id, this.options.inspectJob(id));
  }

  private async bindFinishedJobs() {
    // An exit can race the registration of a very short-lived child. Re-read
    // any live IDs and join snapshots already being captured by exit callbacks.
    if (this.options?.inspectJob) {
      for (const id of this.jobs.keys()) await this.jobFinished(id);
    }
    const bindings = this.checks.flatMap(check => check.binding ?? []);
    if (bindings.length) await Promise.all(bindings);
  }

  async observe<T>(name: string, args: Record<string, unknown>, execute: () => Promise<T>): Promise<T> {
    const tool = name.replaceAll("_", ".");
    const command = tool === "pty.execCommand" && typeof args?.command === "string" ? args.command.trim() : undefined;
    const parsed = analyzeValidationCommand(command);
    const writes = parsed ? parsed.rewrites : !isReadOnlyTool(tool) && !NON_MUTATING_OBSERVATION_TOOLS.has(tool) &&
      !(command && (args.readOnly === true || isSafeReadOnlyCommand(command)));
    // A later tool must not advance the workspace while an already-ended
    // job is still acquiring its digest. Never wait for a running process.
    if ((writes || parsed) && (this.jobs.size || this.checks.some(c => c.binding))) await this.bindFinishedJobs();
    if (writes) {
      this.generation++;
      this.writers++;
    }
    const check = parsed && command ? this.start(command, parsed, args) : undefined;
    try {
      this.signal?.throwIfAborted();
      const result = await execute();
      const object = result && typeof result === "object" ? result as Record<string, unknown> : {};
      if (check) await this.finish(check, object);
      else if (tool === "job.status" || tool === "job.output") {
        if (typeof args.jobId === "string") await this.poll(args.jobId, object);
        else if (Array.isArray(object.jobs)) {
          for (const item of object.jobs) {
            const id = item?.id ?? item?.jobId;
            if (typeof id === "string") await this.poll(id, item);
          }
        }
      }
      return result;
    } catch (error) {
      if (check && !this.signal?.aborted) await this.finish(check, { isError: true });
      throw error;
    } finally {
      if (writes) {
        this.writers--;
        if (check && check.generation !== this.generation) check.overlappingWrite = true;
        this.generation++;
        if (check) check.generation = this.generation;
      }
    }
  }

  async verify(): Promise<TaskCheckReceipt[]> {
    if (!this.size) return [];
    await this.bindFinishedJobs();
    return projectRevision(this.checks, await this.snapshot(), this.generation);
  }
}
