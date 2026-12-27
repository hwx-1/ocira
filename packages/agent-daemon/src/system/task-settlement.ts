import { validateRunCandidate } from "./run-candidates.js";
import { createHash, randomUUID } from "node:crypto";
import type { DagFailure, TaskInput, TaskCheckReceipt } from "@myagent/protocol-sdk";
import { assessOutcome } from "../orchestrator/assess-outcome.js";
import { daemonDb as db, type TaskRow } from "../db/sqlite.js";
import {
  WorktreeCommitError, commitWorktreeChanges, inspectWorktreeCommit, type WorktreeInfo, type WorktreeRevision
} from "../sandbox/git-worktree.js";
import { extractGitErrorDetail } from "../sandbox/worktree-transaction.js";
import { boardFor, groupDelivery, persistOutcome, type TaskEvent, type TaskOutcome } from "./task-outcomes.js";
import { openCheckpoint, readCheckpoint, receiptSummary } from "./task-checkpoint.js";
import { recordBotReminder } from "./bot-reminders.js";
import { recordBotReceipt, resumeReturnedRun } from "./bot-review.js";

interface Attempt {
  id: string;
  taskId: string;
  round: number;
  instructionId: number | null;
  intent: string | null;
}

interface Intent {
  status: TaskOutcome;
  error?: string;
  failure?: DagFailure;
  input?: TaskInput;
  unverifiable?: boolean;
  continueNext?: boolean;
  discardQueued?: boolean;
  revision?: WorktreeRevision;
  checkedCommit?: boolean;
  operationId?: string;
  evidence?: "executor" | "user_review";
  checks?: TaskCheckReceipt[];
  transcript?: { content: string; toolSummary?: string };
}

interface Settlement extends Intent {
  attemptId?: string;
  instructionId?: number;
  commit?: boolean;
  reviewed?: WorktreeRevision;
  checkedRevision?: WorktreeRevision;
  /** Cancelling or failing between two queued follow-ups has no active executor. */
  betweenRounds?: boolean;
}

function current(taskId: string) {
  return db.db.prepare(`SELECT id, task_id AS taskId, round, instruction_id AS instructionId, intent
    FROM task_attempts WHERE task_id = ? AND status = 'running'`).get(taskId) as Attempt | undefined;
}

/** Round numbers can be reused after editing history. Executor callbacks must hold the unique attempt id. */
export function beginAttempt(taskId: string, round: number, instructionId?: number, desktopOwner?: string) {
  const id = randomUUID();
  db.db.transaction(() => {
    // Re-claiming a queued slot or overriding an instruction invalidates its old callbacks.
    // A prepared operation must be reconciled first (the unique index enforces this).
    db.db.prepare(`UPDATE task_attempts SET status = 'superseded', updated_at = ?
      WHERE task_id = ? AND status = 'running' AND intent IS NULL`).run(Date.now(), taskId);
    db.db.prepare("INSERT INTO task_attempts(id, task_id, round, instruction_id, updated_at) VALUES (?,?,?,?,?)")
      .run(id, taskId, round, instructionId ?? null, Date.now());
    openCheckpoint(taskId, round, id, desktopOwner);
    resumeReturnedRun(taskId, round);
  })();
  return id;
}

export function pendingAttemptId(taskId: string) {
  return current(taskId)?.id;
}

function attemptFor(task: TaskRow, instructionId?: number): Attempt {
  const active = current(task.id);
  if (active) return active;
  const instruction = instructionId ?? (task.workerId ? db.getRunningWorkerRound(task.workerId, task.round)?.id : undefined);
  const id = beginAttempt(task.id, task.round, instruction);
  return { id, taskId: task.id, round: task.round, instructionId: instruction ?? null, intent: null };
}

function prepare(attempt: Attempt, intent: Intent) {
  const written = db.db.prepare(`UPDATE task_attempts SET intent = ?, operation_id = COALESCE(?, operation_id), updated_at = ?
    WHERE id = ? AND status = 'running' AND EXISTS (
      SELECT 1 FROM tasks WHERE id = task_attempts.task_id AND round = task_attempts.round
    )`).run(JSON.stringify(intent), intent.operationId ?? null, Date.now(), attempt.id);
  if (!written.changes) throw new Error("执行已被替换，未提交本次结果");
}

function worktree(task: TaskRow): WorktreeInfo {
  if (task.worktreeState !== "active" || !task.worktreePath || !task.branchName || !task.baseRef) {
    throw new Error("任务分支不可用");
  }
  return { worktreePath: task.worktreePath, repoRoot: task.workspacePath, branch: task.branchName, baseRef: task.baseRef };
}

type VerifiedCommit = ReturnType<typeof inspectWorktreeCommit>;

function finalize(task: TaskRow, attempt: Attempt, intent: Intent, committed?: VerifiedCommit) {
  const { id: taskId, round } = task;
  // A text-only exit cannot satisfy a requested code delivery. Recheck here so
  // that normal completion and recovery apply the same gate before releasing dependants.
  if (task.groupId && intent.status === "completed" && boardFor(task)?.planKind === "edit" &&
      (!committed?.hasChanges || committed.commitSha === task.baseRef)) {
    intent = { ...intent, status: "failed", evidence: undefined, continueNext: false,
      error: "本步骤要求修改文件，但未取得相对于任务基线的新提交。已停止后续派发。" };
  }
  const { status, error, input, evidence } = intent;
  return db.db.transaction(() => {
    const claim = db.db.prepare(`UPDATE task_attempts SET status = ?, updated_at = ?
      WHERE id = ? AND task_id = ? AND round = ? AND status = 'running'
      AND EXISTS(SELECT 1 FROM tasks WHERE id = ? AND round = ? AND status = ?)`)
      .run(status, Date.now(), attempt.id, taskId, round, taskId, round, task.status);
    if (!claim.changes) return;
    const pending: Array<{ event: TaskEvent; seq: number }> = [];
    const append = (value: TaskEvent) => {
      const event = { ...value, taskId, round, attemptId: attempt.id };
      const seq = db.appendTaskEvent(taskId, event);
      pending.push({ event, seq });
      return seq;
    };
    if (intent.discardQueued) db.clearQueuedFollowUps(taskId);
    db.updateTaskStatus(taskId, status);
    if (intent.transcript) db.appendTaskTranscript({ taskId, round, role: "assistant", ...intent.transcript, status });
    const projections = persistOutcome(task, attempt.instructionId, status, intent);
    const operation = intent.operationId ? { operationId: intent.operationId } : {};
    if (committed) append({ type: "worktree.committed", branch: task.branchName, ...operation, ...committed });
    const receipt = {
      type: "task.finished", status, ...(evidence && { evidence }), ...(input && { input }),
      ...(status === "failed" && intent.failure && { failure: intent.failure }),
      ...(error && { error }), ...(committed && { commitSha: committed.commitSha }),
      ...(intent.checks?.length && { checks: intent.checks }),
      ...operation,
      // 终态回执带上本轮唯一一份最终答案（干净 Markdown），供只消费终态的客户端直接展示。
      ...(intent.transcript?.content.trim() && { finalAnswer: intent.transcript.content.trim() }),
      delivery: committed ? "task_branch" : status === "completed" ? "workspace" : "draft",
      ...(status === "interrupted" && { reason: "daemon-restart" })
    };
    // Retain compact evidence independently of editable conversation history. No prompts, tool output or questions.
    const proof = { status, evidence, ...operation, revision: intent.revision, checks: intent.checks,
      commitSha: committed?.commitSha, checkedCommit: !!(committed && intent.checkedCommit), delivery: receipt.delivery };
    db.db.prepare("UPDATE task_attempts SET receipt_json = ?, intent = NULL WHERE id = ?")
      .run(JSON.stringify(proof), attempt.id);
    const checkpoint = readCheckpoint(taskId);
    if (intent.continueNext) {
      // Publish the verdict atomically, without closing the task or triggering
      // task-level reminders before the next queued turn.
      append({ type: "task.round_settled", status, finalAnswer: receipt.finalAnswer, error });
    } else {
      recordBotReceipt(projections.botRunId, checkpoint);
      const seq = append({ ...receipt, checkpoint, receiptSummary: receiptSummary(checkpoint),
        ...(projections.botRunId && { botReminder: true }) });
      db.db.prepare("UPDATE task_attempts SET receipt_seq = ? WHERE id = ?").run(seq, attempt.id);
      recordBotReminder(projections.botRunId, taskId, seq);
    }
    return { task, status, pending, ...projections, instructionId: attempt.instructionId,
      continueNext: !!intent.continueNext, unverifiable: !!intent.unverifiable, error };
  })();
}

export type TaskReceipt = NonNullable<ReturnType<typeof finalize>>;

function settleWorktreeCommit(
  task: TaskRow,
  attempt: Attempt,
  initialIntent: Intent,
  options: Pick<Settlement, "reviewed" | "checkedRevision">
): { intent: Intent; committed?: VerifiedCommit } {
  let intent = initialIntent;
  try {
    const subject = task.prompt.replace(/\s+/g, " ").trim().slice(0, 60) || "完成任务改动";
    const result = commitWorktreeChanges(worktree(task), `myagent(${task.id}): ${subject}`, {
      id: attempt.id,
      reviewed: options.reviewed ?? options.checkedRevision,
      prepare: (revision, willCommit) => {
        const { branch, parent, tree } = revision;
        const operationId = willCommit
          ? createHash("sha256").update(JSON.stringify(["git.commit", task.id, branch, parent, tree])).digest("hex")
          : undefined;
        const checked = options.checkedRevision;
        const checkedCommit = !!checked && checked.branch === branch && checked.parent === parent && checked.tree === tree;
        const prepared = { ...intent, revision, operationId, checkedCommit };
        prepare(attempt, prepared);
        intent = prepared;
        return operationId ?? attempt.id;
      }
    });
    if (!result.commitSha) throw new WorktreeCommitError("VERIFICATION_FAILED", "没有可核对的提交");
    return { intent, committed: { ...result, commitSha: result.commitSha } };
  } catch (err) {
    console.error(`[Daemon] 任务 ${task.id} 工作树自动提交失败`, err);
    const error = err instanceof WorktreeCommitError
      ? err.userMessage()
      : new WorktreeCommitError("GIT_COMMIT_FAILED", "Git 提交失败", extractGitErrorDetail(err)).userMessage();
    return {
      intent: {
        operationId: intent.operationId,
        revision: intent.revision,
        checks: intent.checks,
        transcript: intent.transcript,
        status: "failed",
        unverifiable: true,
        error
      }
    };
  }
}

export function settleAttempt(task: TaskRow, options: Settlement): TaskReceipt | undefined {
  if (task.status !== "running" && task.status !== "queued" &&
      !(task.status === "waiting_input" && options.status === "cancelled") && !options.betweenRounds) return;
  const attempt = options.attemptId ? current(task.id) : attemptFor(task, options.instructionId);
  if (!attempt || (options.attemptId && attempt.id !== options.attemptId) ||
      attempt.round !== task.round || attempt.intent ||
      (options.instructionId !== undefined && attempt.instructionId !== options.instructionId)) return;
  const instruction = attempt.instructionId == null ? undefined : db.getWorkerInstruction(attempt.instructionId);
  if (instruction && (instruction.worker_id !== task.workerId || instruction.round !== task.round ||
      (instruction.state !== "running" && !(instruction.state === "overridden" && options.status === "cancelled")))) return;
  const board = boardFor(task);
  const reportError = board?.error || (board && !options.continueNext && !groupDelivery(board, options.transcript?.content)
    ? "没有本轮可交接的产出，未启动后续任务。" : undefined);
  const verdict = assessOutcome({
    status: options.status, round: task.round, error: options.error, input: options.input,
    cli: !!task.workerId && db.getWorker(task.workerId)?.agent_kind === "cli",
    reviewed: !!options.reviewed, unverifiable: options.unverifiable, reportError, checks: options.checks
  });
  let intent: Intent = {
    ...verdict, transcript: options.transcript,
    ...(verdict.status === "failed" && options.failure && { failure: options.failure }),
    continueNext: verdict.status === options.status && options.continueNext,
    discardQueued: options.discardQueued
  };
  let committed: VerifiedCommit | undefined;
  if (intent.status === "completed" && task.workerId) {
    try {
      validateRunCandidate(task, options.commit && !options.reviewed ? options.checkedRevision : undefined, options.checks);
    } catch (error) {
      intent = { status: "failed", unverifiable: true, transcript: intent.transcript, checks: intent.checks,
        error: "候选未通过：" + (error instanceof Error ? error.message.split("\n")[0].slice(0, 160) : "未取得验收凭据") };
    }
  }
  if (intent.status === "completed" && options.commit && task.isolation === "worktree") {
    const settled = settleWorktreeCommit(task, attempt, intent, options);
    intent = settled.intent;
    committed = settled.committed;
  }
  if (!committed) prepare(attempt, intent);
  return finalize(task, attempt, intent, committed);
}

/** Recovery never re-executes a tool or writes to Git. Probes run before the SQLite transaction. */
export function prepareRecovery(task: TaskRow, retryId?: string) {
  const saved = current(task.id);
  if (retryId && (!saved?.intent || saved.id !== retryId)) return;
  let intent: Intent = { status: "interrupted" };
  let committed: VerifiedCommit | undefined;
  if (saved?.intent && saved.round === task.round) {
    try {
      const plan = JSON.parse(saved.intent) as Intent;
      if (plan.revision && plan.status === "completed") {
        if (task.workerId) validateRunCandidate(task, plan.revision, plan.checks);
        committed = inspectWorktreeCommit(worktree(task), plan.revision, plan.operationId ?? saved.id);
      }
      intent = plan;
      if (!retryId && intent.continueNext) {
        intent = { status: "interrupted", error: "本轮已结束，后续追问尚未接续，请核对进度。" };
      }
    } catch {
      intent = { status: "interrupted", error: "无法核对已执行的操作，请检查任务分支与执行记录。未重复提交。" };
    }
  }
  return () => {
    if (saved && current(task.id)?.id !== saved.id) return;
    return finalize(task, saved ?? attemptFor(task), intent, committed);
  };
}

export function pendingRecoveryTasks(): TaskRow[] {
  const rows = db.db.prepare(`WITH RECURSIVE automation(id) AS (
    SELECT task_id FROM bot_runs WHERE status IN ('queued','running','waiting_approval','interrupted') AND task_id IS NOT NULL
    UNION SELECT t.id FROM tasks t JOIN automation a ON t.parent_task_id = a.id
  )
  SELECT id FROM tasks WHERE status = 'running'
    OR (status = 'queued' AND id IN (SELECT id FROM automation))
    OR id IN (SELECT task_id FROM task_attempts WHERE status = 'running' AND intent IS NOT NULL)`).all() as { id: string }[];
  return rows.map(r => db.getTask(r.id)!);
}
