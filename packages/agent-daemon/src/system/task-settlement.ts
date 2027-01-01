import { readOnlyGroupFiles } from "../group-plan/state.js";
import { validateRunCandidate } from "./run-candidates.js";
import { createHash, randomUUID } from "node:crypto";
import type { DagFailure, FileDelivery, GitTurnOutcome, TaskInput, TaskCheckReceipt, TurnFollowUp } from "@myagent/protocol-sdk";
import { fileMessage } from "../delivery/decision.js";
import { assessAttemptFiles } from "../delivery/assessment.js";
import { evaluateFiles, type FileBaseline } from "../delivery/evidence.js";
import { fileOperations } from "../delivery/operations.js";
import { assessOutcome } from "../orchestrator/assess-outcome.js";
import { daemonDb as db, type TaskRow } from "../db/sqlite.js";
import {
  WorktreeCommitError, commitWorktreeChanges, inspectWorktreeCommit, type WorktreeInfo, type WorktreeRevision
} from "../sandbox/git-worktree.js";
import { deliverySnapshot, extractGitErrorDetail, observeWorktreeDirty } from "../sandbox/worktree-transaction.js";
import type { ExecutionStopSummary, ExecutionTelemetry } from "../orchestrator/agent/governor.js";
import { buildFailureDiagnostic, buildNoCommitDiagnostic, type DeliveryDiagnostic } from "./delivery-diagnostic.js";
import { boardFor, groupDelivery, persistOutcome, type TaskEvent, type TaskOutcome } from "./task-outcomes.js";
import { openCheckpoint, readCheckpoint, receiptSummary } from "./task-checkpoint.js";
import { recordBotReminder } from "./bot-reminders.js";
import { settleGroupRequests } from "./group-requests.js";
import { recordBotReceipt, resumeReturnedRun } from "./bot-review.js";
import { compactInterventions, type TaskInterventions } from "./task-reliability.js";

interface Attempt {
  id: string;
  taskId: string;
  round: number;
  instructionId: number | null;
  intent: string | null;
}

export interface TurnTranscript {
  content: string;
  gitOutcome?: GitTurnOutcome;
  interventions?: TaskInterventions;
  /** Separate from the model answer. Only set by the host after an observed workflow failure. */
  failureReport?: string;
  followUp?: TurnFollowUp;
  followUpStatus?: "completed" | "failed";
  toolSummary?: string;
  sourceNodeId?: string;
  publish?: boolean;
}

interface Intent {
  status: TaskOutcome;
  files?: FileDelivery;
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
  transcript?: TurnTranscript;
  executionStop?: ExecutionStopSummary;
  executionTelemetry?: ExecutionTelemetry;
  diagnostic?: DeliveryDiagnostic;
  baseRef?: string;
  gitCode?: string;
  gitStage?: string;
}

interface Settlement extends Intent {
  fileBaseline?: FileBaseline;
  attemptId?: string;
  instructionId?: number;
  commit?: boolean;
  reviewed?: WorktreeRevision;
  localReview?: boolean;
  cliResult?: import("../workers/cli-result.js").CliReceipt;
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
    db.db.prepare(`INSERT INTO task_attempts(id, task_id, round, instruction_id, updated_at, group_membership)
      VALUES (?,?,?,?,?,(SELECT m.membership_id FROM tasks t JOIN group_members m
        ON m.group_id=t.group_id AND m.bot_id=t.bot_id WHERE t.id=?))`)
      .run(id, taskId, round, instructionId ?? null, Date.now(), taskId);
    openCheckpoint(taskId, round, id, desktopOwner);
    resumeReturnedRun(taskId, round);
  })();
  return id;
}

export function pendingAttemptId(taskId: string, instructionId?: number) {
  const attempt = current(taskId);
  return instructionId === undefined || instructionId === attempt?.instructionId ? attempt?.id : undefined;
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

function rejectFiles(intent: Intent, files: FileDelivery, stage: DagFailure["stage"], detail?: string): Intent {
  const summary = detail ?? fileMessage(files);
  return { ...intent, files, status: "failed", error: summary, evidence: undefined, continueNext: false,
    unverifiable: intent.unverifiable || files.outcome === "uncertain",
    failure: { summary, stage, nodeId: intent.failure?.nodeId ?? "delivery" } };
}

function inspectDraft(task: TaskRow, intent: Intent) {
  if (!intent.files || intent.status === "completed" || task.worktreeState !== "active" ||
    !task.worktreePath || !task.branchName || !task.baseRef) return;
  const dirty = observeWorktreeDirty(worktree(task));
  if (dirty !== undefined) intent.files = { ...intent.files, dirty };
}

function rejectReadOnlyChanges(intent: Intent): Intent {
  const error = "只读分析或复测产生了文件改动，未作为交付。请核对任务分支后重新执行。";
  return { ...intent, status: "failed", evidence: undefined, continueNext: false, error,
    failure: { summary: error, stage: "verification", nodeId: "delivery" } };
}

function finalize(task: TaskRow, attempt: Attempt, intent: Intent, committed?: VerifiedCommit) {
  const { id: taskId, round } = task;
  const rawTranscript = intent.transcript?.content;
  // A text-only exit cannot satisfy a requested code delivery. Recheck here so
  // that normal completion and recovery apply the same gate before releasing dependants.
  const board = task.groupId ? boardFor(task) : undefined;
  const stepKind = intent.status === "completed" ? board?.planKind : undefined;
  // Local plans deliver workspace files, with no Git branch or commit to attest.
  const worktreePlan = task.isolation === "worktree" && !!board?.planSourceId;
  let snapshot: ReturnType<typeof deliverySnapshot> | undefined;
  if (worktreePlan && task.worktreePath && task.baseRef) {
    try { snapshot = deliverySnapshot(task.worktreePath, task.baseRef); }
    catch { intent.gitCode ??= "VERIFICATION_FAILED"; }
  }
  const verifiedSnapshot = snapshot && !snapshot.dirty && snapshot.actualBranch === task.branchName &&
    snapshot.treeSha === intent.revision?.tree && snapshot.headSha === committed?.commitSha &&
    intent.baseRef === task.baseRef ? snapshot : undefined;
  if (worktreePlan && intent.status === "completed" && stepKind !== "edit" && (!stepKind || !verifiedSnapshot)) {
    intent = { ...intent, status: "failed", evidence: undefined, continueNext: false,
      error: "无法核验任务类型、分支、基线或提交快照，已保留现场。" };
  }
  if (readOnlyGroupFiles(stepKind) && committed && (committed.hasChanges || committed.commitSha !== task.baseRef)) {
    intent = rejectReadOnlyChanges(intent);
    intent.diagnostic = buildFailureDiagnostic({
      sqlite: db.db,
      task,
      attemptId: attempt.id,
      cause: "read_only_modified",
      summary: intent.error ?? "只读步骤产生了文件改动",
      files: intent.files,
      committed,
      executionStop: intent.executionStop,
      executionTelemetry: intent.executionTelemetry,
      workerTranscript: rawTranscript
    });
  }
  if (stepKind === "edit" && (task.isolation === "worktree"
      ? !verifiedSnapshot || !committed?.hasChanges || committed.commitSha === task.baseRef ||
        !intent.operationId || !intent.revision || intent.revision.parent === committed.commitSha ||
        verifiedSnapshot.treeSha === verifiedSnapshot.baseTree
      : (intent.files?.applied ?? 0) <= 0)) {
    const dirty = intent.files?.dirty ?? (task.worktreeState === "active" && task.worktreePath && task.branchName && task.baseRef
      ? observeWorktreeDirty(worktree(task)) : undefined);
    const { diagnostic, error } = buildNoCommitDiagnostic({
      sqlite: db.db,
      task,
      attemptId: attempt.id,
      files: intent.files,
      committed,
      dirty,
      executionStop: intent.executionStop,
      executionTelemetry: intent.executionTelemetry,
      workerTranscript: rawTranscript
    });
    if (!intent.operationId) committed = undefined;
    intent = {
      ...intent,
      status: "failed",
      evidence: undefined,
      continueNext: false,
      error,
      diagnostic,
      failure: { nodeId: intent.failure?.nodeId ?? "delivery", stage: "verification", summary: diagnostic.summary }
    };
  }
  if (intent.status === "failed" && !intent.diagnostic && task.groupId) {
    intent = {
      ...intent,
      diagnostic: buildFailureDiagnostic({
        sqlite: db.db,
        task,
        attemptId: attempt.id,
        cause: intent.unverifiable && intent.error?.includes("自动提交失败") ? "commit_failed" : "execution_error",
        summary: intent.error || intent.failure?.summary || "任务执行失败",
        files: intent.files,
        committed,
        executionStop: intent.executionStop,
        executionTelemetry: intent.executionTelemetry,
        workerTranscript: rawTranscript
      })
    };
  }
  if (stepKind === "edit" && intent.status === "completed" && !intent.files && !board?.deliveryContract?.outputs.length) {
    // A CLI edit can have a verified non-empty Git diff but no daemon file operations.
    intent.files = { outcome: "satisfied", required: 0, missing: 0, applied: 0 };
  }
  if (intent.diagnostic) {
    intent.diagnostic.git = { ...intent.diagnostic.git, ...snapshot, worktreePath: task.worktreePath ?? undefined,
      stage: intent.gitStage ?? intent.failure?.stage ?? "verification", code: intent.gitCode ?? intent.diagnostic.cause };
  }
  const { status, error, input, evidence } = intent;
  // Never publish a model's completion claim after the actual delivery failed.
  if (intent.transcript && status !== "completed" && status !== "waiting_input") {
    intent.transcript = {
      ...intent.transcript,
      content: status === "failed" && intent.transcript.failureReport || "",
      ...(intent.transcript.followUpStatus !== status ? { followUp: undefined, followUpStatus: undefined } : {})
    };
  }
  const activeFollowUp =
    intent.transcript?.followUp && intent.transcript.followUpStatus === status
      ? intent.transcript.followUp
      : undefined;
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
    if (intent.transcript) {
      const { content, toolSummary, sourceNodeId, publish } = intent.transcript;
      db.appendTaskTranscript({ taskId, round, role: "assistant", content, toolSummary, status });
      if (publish && content.trim() && (status === "completed" || status === "waiting_input" ||
          status === "failed" && intent.transcript.failureReport)) {
        append({
          type: "task.final_answer",
          status,
          finalAnswer: content.trim(),
          ...(activeFollowUp ? { followUp: activeFollowUp } : {}),
          ...(sourceNodeId && { sourceNodeId }),
          timestamp: Date.now()
        });
      }
    }
    const projections = persistOutcome(task, attempt.instructionId, status, intent);
    if (projections.board?.planSourceId && !intent.continueNext) {
      db.db.prepare("UPDATE group_board_tasks SET delivery_attempt_id=? WHERE id=? AND task_id=?")
        .run(attempt.id, projections.board.id, taskId);
    }
    const operation = intent.operationId ? { operationId: intent.operationId } : {};
    const report = status === "failed" && intent.transcript?.failureReport?.trim()
      ? { finalAnswerKind: "failure_report" as const } : {};
    if (committed) append({ type: "worktree.committed", branch: task.branchName, ...operation, ...committed });
    const receipt = {
      type: "task.finished", status, ...(evidence && { evidence }), ...(input && { input }),
      ...(status === "completed" && intent.transcript?.gitOutcome && { gitOutcome: intent.transcript.gitOutcome }),
      ...(status === "failed" && intent.failure && { failure: intent.failure }),
      ...(status === "failed" && intent.diagnostic && { diagnostic: intent.diagnostic }),
      ...(error && { error }), ...(committed && { commitSha: committed.commitSha }),
      ...(intent.files && { files: intent.files }),
      ...(intent.checks?.length && { checks: intent.checks }),
      ...operation,
      // 终态回执带上本轮唯一一份最终答案（干净 Markdown），供只消费终态的客户端直接展示。
      ...(intent.transcript?.content.trim() && { finalAnswer: intent.transcript.content.trim() }),
      ...report,
      ...(activeFollowUp ? { followUp: activeFollowUp } : {}),
      delivery: committed ? "task_branch" : status === "completed" ? "workspace" : "draft",
      ...(status === "interrupted" && { reason: "daemon-restart" })
    };
    // Retain compact evidence independently of editable conversation history. No prompts, tool output or questions.
    const recovery = task.round === 1 && projections.board?.planSourceId ?
      db.db.prepare("SELECT plan_recovery AS code FROM group_board_tasks WHERE id=? AND task_id=?")
        .get(projections.board.id, taskId) as { code?: string } | undefined : undefined;
    const actions = [...(intent.transcript?.interventions?.actions ?? [])];
    if (intent.checks?.some(c => c.superseded && (c.status === "failed" || c.status === "stale"))) actions.push("check");
    if (recovery?.code === "draft" || recovery?.code === "draft_check") actions.push("delivery");
    if (recovery?.code === "environment" || recovery?.code === "delivery" ||
        recovery?.code === "restart" || recovery?.code === "connection") actions.push(recovery.code);
    const interventions = compactInterventions(status, { ...intent.transcript?.interventions, actions }, error);
    const proof = { status, evidence, baseRef: task.baseRef, baseTree: snapshot?.baseTree,
      ...(status === "interrupted" && { snapshot }), ...operation, revision: intent.revision, checks: intent.checks, files: intent.files,
      ...(Object.keys(interventions).length && { interventions }),
      ...(status === "failed" && intent.diagnostic && { diagnostic: intent.diagnostic }),
      commitSha: committed?.commitSha, checkedCommit: !!(committed && intent.checkedCommit), delivery: receipt.delivery };
    db.db.prepare("UPDATE task_attempts SET receipt_json = ?, intent = NULL WHERE id = ?")
      .run(JSON.stringify(proof), attempt.id);
    settleGroupRequests(task, attempt.id, status, receipt.finalAnswer, projections.notifications, !!intent.continueNext);
    const checkpoint = readCheckpoint(taskId);
    if (intent.continueNext) {
      // Publish the verdict atomically, without closing the task or triggering
      // task-level reminders before the next queued turn.
      append({
        type: "task.round_settled",
        status,
        finalAnswer: receipt.finalAnswer,
        ...report,
        ...(activeFollowUp ? { followUp: activeFollowUp } : {}),
        error
      });
    } else {
      recordBotReceipt(projections.botRunId, checkpoint);
      const seq = append({ ...receipt, checkpoint, receiptSummary: receiptSummary(checkpoint),
        ...(projections.botRunId && { botReminder: true }) });
      db.db.prepare("UPDATE task_attempts SET receipt_seq = ? WHERE id = ?").run(seq, attempt.id);
      recordBotReminder(projections.botRunId, taskId, seq);
    }
    return { task, status, pending, ...projections, instructionId: attempt.instructionId,
      continueNext: !!intent.continueNext, unverifiable: !!intent.unverifiable, error, finalAnswer: receipt.finalAnswer };
  })();
}

export type TaskReceipt = NonNullable<ReturnType<typeof finalize>>;

function settleWorktreeCommit(
  task: TaskRow,
  attempt: Attempt,
  initialIntent: Intent,
  options: Pick<Settlement, "reviewed" | "checkedRevision">,
  verifyTree: ReturnType<typeof assessAttemptFiles>["verifyTree"],
  readOnly: boolean
): { intent: Intent; committed?: VerifiedCommit } {
  let intent = initialIntent;
  try {
    const subject = task.prompt.replace(/\s+/g, " ").trim().slice(0, 60) || "完成任务改动";
    const result = commitWorktreeChanges(worktree(task), `myagent(${task.id}): ${subject}`, {
      id: attempt.id,
      reviewed: options.reviewed ?? options.checkedRevision,
      prepare: (revision, willCommit) => {
        const { branch, parent, tree } = revision;
        if (readOnly && (willCommit || parent !== task.baseRef)) {
          intent = rejectReadOnlyChanges(intent);
          throw new Error(intent.error);
        }
        const problem = verifyTree(worktree(task), tree);
        if (problem) {
          intent = rejectFiles(intent, problem.files, "verification", problem.detail);
          throw new Error(intent.error);
        }
        const operationId = willCommit
          ? createHash("sha256").update(JSON.stringify(["git.commit", task.id, branch, parent, tree])).digest("hex")
          : undefined;
        const checked = options.checkedRevision;
        const checkedCommit = !!checked && checked.branch === branch && checked.parent === parent && checked.tree === tree;
        const prepared = { ...intent, baseRef: task.baseRef ?? undefined, revision, operationId, checkedCommit };
        prepare(attempt, prepared);
        intent = prepared;
        return operationId ?? attempt.id;
      }
    });
    if (!result.commitSha) throw new WorktreeCommitError("VERIFICATION_FAILED", "没有可核对的提交");
    return { intent, committed: { ...result, commitSha: result.commitSha } };
  } catch (err) {
    if (intent.status === "failed") return { intent };
    console.error(`[Daemon] 任务 ${task.id} 工作树自动提交失败`, err);
    const error = err instanceof WorktreeCommitError
      ? err.userMessage()
      : new WorktreeCommitError("GIT_COMMIT_FAILED", "Git 提交失败", extractGitErrorDetail(err)).userMessage();
    return {
      intent: {
        gitCode: err instanceof WorktreeCommitError ? err.code : "GIT_COMMIT_FAILED",
        gitStage: intent.operationId ? "commit" : "snapshot",
        operationId: intent.operationId,
        files: intent.files,
        revision: intent.revision,
        checks: intent.checks,
        transcript: intent.transcript,
        executionStop: intent.executionStop,
        executionTelemetry: intent.executionTelemetry,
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
  const worker = task.workerId ? db.getWorker(task.workerId) : undefined;
  const hasContract = Boolean(worker?.run_task_id && db.getRunTask(worker.run_task_id)?.contract_json);
  const resumedDraft = board?.planSourceId && db.db.prepare(
    "SELECT 1 FROM group_board_tasks WHERE id=? AND task_id=? AND plan_recovery='draft_check'"
  ).get(board.id, task.id);
  const missingRecheck = resumedDraft && !options.reviewed &&
    !options.checks?.some(check => !check.superseded && check.status === "passed" && check.exitCode === 0 && check.digest);
  const verdict = assessOutcome({
    status: options.status, round: task.round, error: options.error, input: options.input,
    cli: worker?.agent_kind === "cli",
    cliResult: worker?.agent_kind === "cli" && options.cliResult?.workerId === worker.id &&
      options.cliResult.round === task.round && options.cliResult.instructionId === instruction?.id &&
      (task.isolation === "local" || options.checkedRevision) ? options.cliResult : undefined,
    reviewed: task.isolation === "worktree" ? !!options.reviewed : !!options.localReview,
    unverifiable: options.unverifiable,
    reportError: reportError || (missingRecheck && !options.checks?.some(c => !c.superseded && c.status !== "passed")
      ? "已恢复上次草稿，仍需在当前文件上重新执行验证命令。" : undefined), checks: options.checks,
    strictChecks: !!resumedDraft || hasContract || board?.planKind === "verify"
  });
  let intent: Intent = {
    ...verdict, transcript: options.transcript,
    executionStop: options.executionStop,
    executionTelemetry: options.executionTelemetry,
    ...(verdict.status === "failed" && options.failure && { failure: options.failure }),
    continueNext: verdict.status === options.status && options.continueNext,
    discardQueued: options.discardQueued
  };
  let committed: VerifiedCommit | undefined;
  const expected = board?.deliveryContract ?? db.getTaskRound(task.id, task.round)?.deliveryContract;
  const { result: files, verifyTree } = assessAttemptFiles(task, attempt.id, options.fileBaseline, expected?.outputs);
  if (intent.status === "waiting_input" && options.fileBaseline?.issue && files?.outcome === "blocked") {
    intent.files = files;
  }
  if (files && intent.status !== "waiting_input") {
    intent.files = files;
    if (files.outcome !== "satisfied" && intent.status !== "cancelled" &&
        (options.status === "completed" || options.fileBaseline?.issue || files.reason !== "missing_output")) {
      intent = rejectFiles(intent, files, options.fileBaseline?.issue ? "preparation" :
        files.reason === "missing_output" ? "verification" : "execution");
    } else if (files.outcome === "satisfied" && intent.status !== "completed" &&
        intent.checks?.some(c => !c.superseded && c.status !== "passed")) {
      intent.files = { ...files, outcome: "partial", reason: "check_failed" };
    }
  }
  if (intent.status === "completed" && task.workerId) {
    try {
      validateRunCandidate(task, options.commit && !options.reviewed ? options.checkedRevision : undefined, options.checks);
    } catch (error) {
      intent = { status: "failed", files: intent.files, unverifiable: true, transcript: intent.transcript, checks: intent.checks,
        error: "候选未通过：" + (error instanceof Error ? error.message.split("\n")[0].slice(0, 160) : "未取得验收凭据") };
    }
  }
  if (intent.status === "completed" && options.commit && task.isolation === "worktree") {
    const settled = settleWorktreeCommit(task, attempt, intent, options, verifyTree, readOnlyGroupFiles(board?.planKind));
    intent = settled.intent;
    committed = settled.committed;
  }
  if (!committed) {
    inspectDraft(task, intent);
    prepare(attempt, intent);
  }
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
  if (saved && !intent.files && intent.status === "interrupted") {
    intent.files = evaluateFiles(fileOperations(saved.id));
    inspectDraft(task, intent);
  }
  return () => {
    if (saved && current(task.id)?.id !== saved.id) return;
    if (committed && intent.revision && saved) {
      try { committed = inspectWorktreeCommit(worktree(task), intent.revision, intent.operationId ?? saved.id); }
      catch {
        committed = undefined;
        intent = { status: "interrupted", error: "恢复前工作树发生变化，已保留现场。" };
      }
    }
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
