import type Database from "better-sqlite3";
import type { FileDelivery } from "@myagent/protocol-sdk";
import type { ExecutionStopSummary, ExecutionTelemetry } from "../orchestrator/agent/governor.js";
import type { TaskRow } from "../db/sqlite.js";
import type { WorktreeVerifiedCommit } from "../sandbox/git-worktree.js";

export type DeliveryFailureCause =
  | "governor_stopped"
  | "step_limit"
  | "approvals_denied"
  | "no_write_attempted"
  | "writes_not_committed"
  | "worktree_dirty"
  | "commit_failed"
  | "read_only_modified"
  | "execution_error";

export interface DeliveryDiagnostic {
  cause: DeliveryFailureCause;
  summary: string;
  git?: {
    baseRef?: string;
    headSha?: string;
    worktreePath?: string;
    actualBranch?: string;
    treeSha?: string;
    baseTree?: string;
    stage?: string;
    code?: string;
    pendingFiles?: number;
    branch?: string;
    dirty?: boolean;
    changedFiles?: number;
  };
  execution?: {
    toolCalls: number;
    fileWritesApplied: number;
    rejectedApprovals: number;
    rejectedReason?: string;
    governorStopReason?: string;
    nonMutatingSteps?: number;
    productiveDiscoverySteps?: number;
    emptySearchSteps?: number;
  };
  /** Bounded excerpt of the worker's own final blocker/handoff text (untrusted note, never a deliverable). */
  workerNote?: string;
}

export interface StepFailureRecord {
  attempt: number;
  attemptId?: string;
  git?: DeliveryDiagnostic["git"];
  taskId: string | null;
  cause?: DeliveryFailureCause;
  summary: string;
  error: string;
  baseRef?: string;
  headSha?: string;
  toolCalls?: number;
  fileWritesApplied?: number;
  rejectedApprovals?: number;
  governorStopReason?: string;
  workerNote?: string;
  failedAt: number;
}

interface AttemptExecutionFacts {
  toolCalls: number;
  fileWritesApplied: number;
  rejectedApprovals: number;
  rejectedReason?: string;
}

const MAX_WORKER_NOTE_CHARS = 1_200;

export function sanitizeWorkerNote(raw?: string | null): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const compact = trimmed.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  if (compact.length <= MAX_WORKER_NOTE_CHARS) return compact;
  return `${compact.slice(0, 750)}\n…（已截断）…\n${compact.slice(-400)}`;
}

export function collectAttemptExecutionFacts(
  sqlite: Database.Database,
  taskId: string,
  attemptId: string
): AttemptExecutionFacts {
  try {
    // Legacy unbound observations can only be attributed to a single attempt.
    // Never import an earlier round's denials or tool count into a new failure.
    const only = !sqlite.prepare("SELECT 1 FROM task_attempts WHERE task_id=? AND id<>? LIMIT 1").get(taskId, attemptId);
    const toolsRow = sqlite.prepare("SELECT COUNT(*) AS cnt FROM tool_calls WHERE task_id=? AND (attempt_id=? OR (? AND attempt_id IS NULL))")
      .get(taskId, attemptId, Number(only)) as { cnt?: number } | undefined;
    const writesRow = sqlite.prepare("SELECT COUNT(*) AS cnt FROM task_file_operations WHERE attempt_id = ? AND state = 'applied'")
      .get(attemptId) as { cnt?: number } | undefined;
    const rejectedRow = sqlite.prepare(
      `SELECT COUNT(*) AS cnt, MAX(resolved_by) AS resolvedBy
       FROM approvals WHERE task_id = ? AND (attempt_id = ? OR (? AND attempt_id IS NULL)) AND status = 'rejected'`
    ).get(taskId, attemptId, Number(only)) as { cnt?: number; resolvedBy?: string | null } | undefined;
    return {
      toolCalls: Number(toolsRow?.cnt ?? 0),
      fileWritesApplied: Number(writesRow?.cnt ?? 0),
      rejectedApprovals: Number(rejectedRow?.cnt ?? 0),
      ...(rejectedRow?.resolvedBy ? { rejectedReason: rejectedRow.resolvedBy } : {})
    };
  } catch {
    return { toolCalls: 0, fileWritesApplied: 0, rejectedApprovals: 0 };
  }
}

function describeStopReason(stop: ExecutionStopSummary): string {
  switch (stop.reason) {
    case "step-limit":
      return `达到单节点工具步数上限（已执行 ${stop.nonMutatingSteps} 步非写入操作）`;
    case "duplicate-loop":
      return "连续重复相同工具调用触发执行熔断";
    case "tool-select-churn":
      return "连续切换工具未执行实质操作触发执行熔断";
    case "blocked-tools":
      return "终端执行多次被拒绝，已停止重复尝试";
    case "stalled-no-action": {
      const parts = [
        `累计探索 ${stop.nonMutatingSteps} 步仍未写入文件触发执行熔断`,
        stop.productiveDiscoverySteps > 0 ? `有效读取 ${stop.productiveDiscoverySteps} 步` : "",
        stop.emptySearchSteps > 0 ? `空命中检索 ${stop.emptySearchSteps} 次` : "",
        stop.rejectedToolSteps > 0 ? `工具被拒 ${stop.rejectedToolSteps} 次` : ""
      ].filter(Boolean);
      return parts.join("，");
    }
  }
}

export function buildNoCommitDiagnostic(params: {
  sqlite: Database.Database;
  task: Pick<TaskRow, "id" | "baseRef" | "branchName">;
  attemptId: string;
  files?: FileDelivery;
  committed?: WorktreeVerifiedCommit;
  dirty?: boolean;
  executionStop?: ExecutionStopSummary;
  executionTelemetry?: ExecutionTelemetry;
  workerTranscript?: string;
}): { diagnostic: DeliveryDiagnostic; error: string } {
  const { sqlite, task, attemptId, files, committed, dirty, executionStop, executionTelemetry, workerTranscript } = params;
  const facts = collectAttemptExecutionFacts(sqlite, task.id, attemptId);
  const appliedWrites = Math.max(files?.applied ?? 0, facts.fileWritesApplied);
  const isDirty = dirty ?? files?.dirty;
  const workerNote = sanitizeWorkerNote(workerTranscript);
  const git = {
    ...(task.baseRef ? { baseRef: task.baseRef } : {}),
    ...(committed?.commitSha ? { headSha: committed.commitSha } : {}),
    ...(task.branchName ? { branch: task.branchName } : {}),
    ...(isDirty !== undefined ? { dirty: isDirty } : {}),
    ...(committed ? { changedFiles: committed.changedFiles } : {})
  };
  const execution = {
    toolCalls: facts.toolCalls,
    fileWritesApplied: appliedWrites,
    rejectedApprovals: facts.rejectedApprovals,
    ...(facts.rejectedReason ? { rejectedReason: facts.rejectedReason } : {}),
    ...(executionStop ? { governorStopReason: executionStop.reason } : {}),
    ...(executionStop || executionTelemetry ? {
      nonMutatingSteps: executionStop?.nonMutatingSteps ?? executionTelemetry?.nonMutatingSteps,
      productiveDiscoverySteps: executionStop?.productiveDiscoverySteps ?? executionTelemetry?.productiveDiscoverySteps,
      emptySearchSteps: executionStop?.emptySearchSteps ?? executionTelemetry?.emptySearchSteps
    } : {})
  };

  let cause: DeliveryFailureCause;
  let summary: string;

  if (isDirty || committed?.hasChanges) {
    cause = isDirty ? "worktree_dirty" : "writes_not_committed";
    summary = isDirty ? "存在未提交修改，已保留工作树" : "仅检测到已有 HEAD，缺少本次新提交凭据";
  } else if (appliedWrites > 0) {
    cause = isDirty ? "worktree_dirty" : "writes_not_committed";
    summary = isDirty
      ? `本地有 ${appliedWrites} 次文件写入且工作树存在未提交改动，未能形成相对于基线的新提交`
      : `本地有 ${appliedWrites} 次文件写入记录，但工作树与基线无差异（请检查目标路径是否被 .gitignore 忽略或已被还原）`;
  } else if (executionStop) {
    cause = executionStop.reason === "step-limit" ? "step_limit" : "governor_stopped";
    const extras: string[] = [];
    if (facts.rejectedApprovals > 0 && executionStop.rejectedToolSteps === 0) {
      extras.push(`期间有 ${facts.rejectedApprovals} 次审批被拒绝`);
    }
    extras.push("本地 0 次文件写入");
    summary = [describeStopReason(executionStop), ...extras].join("；");
  } else if (facts.rejectedApprovals > 0) {
    cause = "approvals_denied";
    summary = `执行期间有 ${facts.rejectedApprovals} 次操作审批被拒绝${facts.rejectedReason ? `（${facts.rejectedReason}）` : ""}，本地 0 次文件写入`;
  } else {
    cause = "no_write_attempted";
    summary = facts.toolCalls > 0
      ? `共调用 ${facts.toolCalls} 次查询/只读工具，但未执行任何文件写入，工作区无改动`
      : "未执行任何文件写入，工作区与任务基线一致";
  }

  const diagnostic: DeliveryDiagnostic = {
    cause,
    summary,
    ...(Object.keys(git).length ? { git } : {}),
    execution,
    ...(workerNote ? { workerNote } : {})
  };

  const error = appliedWrites > 0
    ? `本步骤要求修改文件，虽有本地文件写入记录但未取得相对于任务基线的新提交（${summary}）。已停止后续派发。`
    : `本步骤要求修改文件，但未取得相对于任务基线的新提交（${summary}）。已停止后续派发。`;

  return { diagnostic, error };
}

export function buildFailureDiagnostic(params: {
  sqlite: Database.Database;
  task: Pick<TaskRow, "id" | "baseRef" | "branchName">;
  attemptId: string;
  cause: DeliveryFailureCause;
  summary: string;
  files?: FileDelivery;
  committed?: WorktreeVerifiedCommit;
  executionStop?: ExecutionStopSummary;
  executionTelemetry?: ExecutionTelemetry;
  workerTranscript?: string;
}): DeliveryDiagnostic {
  const { sqlite, task, attemptId, cause, summary, files, committed, executionStop, executionTelemetry, workerTranscript } = params;
  const facts = collectAttemptExecutionFacts(sqlite, task.id, attemptId);
  const appliedWrites = Math.max(files?.applied ?? 0, facts.fileWritesApplied);
  const workerNote = sanitizeWorkerNote(workerTranscript);
  const git = {
    ...(task.baseRef ? { baseRef: task.baseRef } : {}),
    ...(committed?.commitSha ? { headSha: committed.commitSha } : {}),
    ...(task.branchName ? { branch: task.branchName } : {}),
    ...(files?.dirty !== undefined ? { dirty: files.dirty } : {}),
    ...(committed ? { changedFiles: committed.changedFiles } : {})
  };
  return {
    cause,
    summary: summary.split("\n")[0].slice(0, 240),
    ...(Object.keys(git).length ? { git } : {}),
    execution: {
      toolCalls: facts.toolCalls,
      fileWritesApplied: appliedWrites,
      rejectedApprovals: facts.rejectedApprovals,
      ...(facts.rejectedReason ? { rejectedReason: facts.rejectedReason } : {}),
      ...(executionStop ? { governorStopReason: executionStop.reason } : {}),
      ...(executionStop || executionTelemetry ? {
        nonMutatingSteps: executionStop?.nonMutatingSteps ?? executionTelemetry?.nonMutatingSteps,
        productiveDiscoverySteps: executionStop?.productiveDiscoverySteps ?? executionTelemetry?.productiveDiscoverySteps,
        emptySearchSteps: executionStop?.emptySearchSteps ?? executionTelemetry?.emptySearchSteps
      } : {})
    },
    ...(workerNote ? { workerNote } : {})
  };
}

/** The diagnostic category alone is too coarse. In particular, an exit code
 * and a later timeout are both execution_error. Count the contiguous suffix
 * supported by the recorded diagnostics, never every attempt on this step. */
export function failureStreak(
  history: readonly Pick<StepFailureRecord, "cause" | "summary" | "governorStopReason" | "git" | "baseRef">[],
  diagnostic?: DeliveryDiagnostic, error?: string | null
) {
  const summary = (diagnostic?.summary ?? error)?.trim();
  const stop = diagnostic?.execution?.governorStopReason;
  let count = 1;
  for (let i = history.length - 1; i >= 0; i--) {
    const previous = history[i]!;
    if (previous.cause !== diagnostic?.cause) break;
    // Older diagnostic records may lack a Git snapshot. A different known
    // baseline or tree invalidates a streak even when the message is identical.
    const base = previous.git?.baseRef ?? previous.baseRef;
    if (base && diagnostic?.git?.baseRef && base !== diagnostic.git.baseRef) break;
    if (previous.git?.treeSha && diagnostic?.git?.treeSha && previous.git.treeSha !== diagnostic.git.treeSha) break;
    if (stop || previous.governorStopReason) {
      if (stop !== previous.governorStopReason) break;
    } else if (!summary || summary !== previous.summary?.trim()) break;
    count++;
  }
  return count;
}
