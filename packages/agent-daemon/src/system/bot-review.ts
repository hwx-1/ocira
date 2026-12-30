import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { inspectWorktreeCommit, type WorktreeRevision } from "../sandbox/git-worktree.js";
import type { BotReviewDecision, BotRun, TaskCheckpoint } from "@myagent/protocol-sdk";
import { isBotRunActive } from "@myagent/protocol-sdk";
import { daemonDb as db, type BotRunRow, type WorkerRow, type TaskRow } from "../db/sqlite.js";
import { readCheckpoint } from "./task-checkpoint.js";

interface Receipt {
  attempt_id: string;
  checkpoint: string;
  decision: BotReviewDecision | null;
  decided_at: number | null;
  superseded: number;
}

function latest(runId: string) {
  return db.db.prepare(`SELECT r.attempt_id, r.checkpoint, r.decision, r.decided_at, COALESCE(g.superseded, 0) AS superseded
    FROM bot_run_receipts r LEFT JOIN github_check_sources g ON g.run_id=r.run_id
    WHERE r.run_id=? ORDER BY r.id DESC LIMIT 1`).get(runId) as Receipt | undefined;
}

/** Called only by the receipt transaction, after the optional Git operation was reconciled. */
export function recordBotReceipt(runId: string | undefined, point: TaskCheckpoint | undefined) {
  if (!runId || !point?.ownerBotId || point.status === "waiting_input") return;
  db.db.prepare(`INSERT INTO bot_run_receipts (run_id, attempt_id, checkpoint)
    SELECT id, ?, ? FROM bot_runs WHERE id=? AND task_id=? AND bot_id=? AND status=?`)
    .run(point.attemptId, JSON.stringify(point), runId, point.taskId, point.ownerBotId, point.status);
}

export function runEvidence(run: BotRunRow): Pick<BotRun, "review" | "checkpoint"> {
  if (!run.task_id) return {};
  if (isBotRunActive(run.status)) {
    const point = readCheckpoint(run.task_id);
    return point?.ownerBotId === run.bot_id ? { checkpoint: point } : {};
  }
  const receipt = latest(run.id);
  if (!receipt) return {}; // Older runs cannot inherit a subsequent round's proof.
  const checkpoint: TaskCheckpoint = JSON.parse(receipt.checkpoint);
  if (checkpoint.taskId !== run.task_id || checkpoint.ownerBotId !== run.bot_id || checkpoint.status !== run.status) return {};
  if (run.status !== "completed") return { checkpoint };
  const attemptId = receipt.attempt_id;
  if (receipt.decision) {
    return { checkpoint, review: { attemptId, state: receipt.decision, decidedAt: receipt.decided_at! } };
  }
  const task = db.getTask(run.task_id);
  const current = task?.status === "completed" && task.botId === run.bot_id ? readCheckpoint(run.task_id) : undefined;
  const eligible = !receipt.superseded && current && current.attemptId === attemptId && current.status === "completed" &&
    current.totalChecks === current.passedChecks + (current.unverifiedChecks ?? 0) && current.delivery !== "draft" &&
    (current.delivery !== "task_branch" || !!current.commitSha);
  return eligible
    ? { checkpoint: current, review: { attemptId, state: "pending" } }
    : { checkpoint, review: { attemptId, state: "superseded" } };
}

/** Acknowledges this stored result only. No task dispatch, tool, approval, or workspace mutation. */
export function decideBotRun(runId: string, attemptId: string, decision: unknown) {
  if (decision !== "accepted" && decision !== "returned") throw new Error("无效的验收决定");
  // Inspect Git outside the write transaction. Recheck the current attempt and decision inside it.
  const target = db.getBotRun(runId);
  if (target?.task_id) {
    const { review, checkpoint } = runEvidence(target);
    if (review?.state === "pending" && review.attemptId === attemptId) {
      const task = db.getTask(target.task_id)!;
      if (task.isolation === "worktree" && (checkpoint?.delivery !== "applied" || decision === "returned")) {
        verifyBranch(task, attemptId);
      }
    }
  }
  return db.db.transaction(() => {
    const row = db.getBotRun(runId);
    if (!row) throw new Error("运行不存在");
    const { review } = runEvidence(row);
    if (!review || review.attemptId !== attemptId) throw new Error("运行回执已变化，请刷新后核对");
    if (review.state === decision) return { row, changed: false };
    if (review.state !== "pending") throw new Error("本次结果已处理或已过期，请刷新后核对");
    const now = Date.now();
    const result = db.db.prepare(`UPDATE bot_run_receipts SET decision=?, decided_at=?
      WHERE run_id=? AND attempt_id=? AND decision IS NULL`).run(decision, now, runId, attemptId);
    if (result.changes !== 1) throw new Error("运行回执已变化，请刷新后核对");
    db.db.prepare("UPDATE bot_runs SET updated_at=? WHERE id=?").run(now, runId);
    // Keep a just-reviewed task reachable after it leaves the pending window.
    // This is task activity, not a new message or execution round.
    db.db.prepare("UPDATE tasks SET updated_at=MAX(updated_at, ?) WHERE id=?").run(now, row.task_id);
    return { row: db.getBotRun(runId)!, changed: true };
  })();
}

/** A return can only resume its original task, worker and checkpoint. */
function currentReturn(task: TaskRow) {
  if (task.status !== "completed" || task.archivedAt || !task.workerId || !task.botId) return;
  const run = db.getBotRunByTask(task.id);
  if (!run || run.status !== "completed" || run.bot_id !== task.botId || run.worker_id !== task.workerId) return;
  const receipt = latest(run.id);
  if (!receipt || receipt.decision !== "returned" || receipt.superseded) return;
  const point = readCheckpoint(task.id);
  if (point?.attemptId === receipt.attempt_id && point.round === task.round && point.ownerBotId === task.botId) {
    return { run, attemptId: receipt.attempt_id };
  }
}

export function currentReturnAttempt(task: TaskRow) {
  return currentReturn(task)?.attemptId;
}

/** A new explicit instruction can replace a drained built-in worker, never a live or abandoned one. */
export function prepareReturn(worker: WorkerRow, taskId: string, requestId?: string | null) {
  const task = db.getTask(taskId);
  const returned = task && currentReturn(task);
  if (!task?.botId || !returned || worker.id !== task.workerId || worker.task_id !== taskId ||
    worker.bot_id !== task.botId || worker.agent_kind !== "builtin" || !worker.released_at || worker.paused ||
    worker.run_id || worker.run_task_id) {
    throw new Error("执行器已释放，请先核对任务和本轮退回记录");
  }
  const { run, attemptId } = returned;
  const bot = db.getBot(task.botId);
  const automation = db.getBotAutomation(run.automation_id);
  if (!bot?.enabled || !automation?.enabled || automation.bot_id !== bot.id) throw new Error("Bot 或自动化已停用，无法接续");
  if (db.db.prepare("SELECT 1 FROM worker_audit WHERE worker_id=? AND action IN ('release','abandon')").get(worker.id)) {
    throw new Error("执行器已手动释放，请重新派发");
  }
  if (requestId && db.workerInstructionForRequest(worker.id, requestId)) throw new Error("这条指令已处理，请刷新后核对");
  if (db.hasActiveBotRun(automation.id, run.id)) throw new Error("该自动化已有活动任务，请稍后接续");
  const group = task.groupId ? db.getGroup(task.groupId) : undefined;
  const project = group?.project_path || automation.project_path || bot.project_path || db.listProjects()[0]?.path;
  if (task.groupId !== automation.group_id || (task.groupId && (!group || !db.listGroupMembers(task.groupId).includes(bot.id))) ||
      !project || path.resolve(project) !== task.workspacePath || !fs.existsSync(project) ||
      (!task.groupId && automation.isolation !== task.isolation) ||
      (bot.approval_mode === "manual" && !task.requirePlanApproval)) {
    throw new Error("Bot 目标或权限已变化，请按当前范围重新派发");
  }
  if (task.isolation === "worktree") verifyBranch(task, attemptId);
  return () => {
    // The caller binds this replacement and its first instruction in one transaction.
    const id = `worker_${randomUUID().slice(0, 8)}`;
    const changed = db.db.prepare(`UPDATE tasks SET worker_id=? WHERE id=? AND worker_id=? AND round=? AND status='completed'`)
      .run(id, taskId, worker.id, task.round);
    if (!changed.changes) throw new Error("任务已变化，请刷新后核对");
    db.createWorker({ id, agentKind: "builtin", botId: task.botId, groupId: task.groupId, projectPath: task.workspacePath,
      taskId, worktreePath: task.worktreePath, branchName: task.branchName, baseRef: task.baseRef });
    // Detach the released handle so an old stop/abandon cannot target the replacement.
    db.db.prepare("UPDATE workers SET task_id=NULL WHERE id=? AND released_at IS NOT NULL").run(worker.id);
    db.appendWorkerAudit({ workerId: worker.id, action: "handoff", reason: `${taskId} → ${id}` });
    db.updateBotRun(run.id, { workerId: id });
    return id;
  };
}

function verifyBranch(task: TaskRow, attemptId: string) {
  if (task.worktreeState !== "active" || !task.worktreePath || !task.baseRef || !task.branchName) {
    throw new Error("任务分支已应用、已丢弃或不可用，请重新核对");
  }
  const row = db.db.prepare("SELECT receipt_json AS proof FROM task_attempts WHERE id=? AND task_id=?")
    .get(attemptId, task.id) as { proof: string } | undefined;
  const proof: { revision?: WorktreeRevision; commitSha?: string; operationId?: string } = JSON.parse(row?.proof || "{}");
  if (!proof.revision || !proof.commitSha) throw new Error("缺少可核对的任务分支回执");
  const actual = inspectWorktreeCommit({ worktreePath: task.worktreePath, branch: task.branchName,
    baseRef: task.baseRef, repoRoot: task.workspacePath }, proof.revision, proof.operationId ?? attemptId);
  if (actual.commitSha !== proof.commitSha) throw new Error("任务分支已变化，请重新核对");
}

/** Only the next explicit follow-up on the same returned task can reopen a terminal Bot run. */
export function resumeReturnedRun(taskId: string, round: number) {
  if (round < 2) return;
  const run = db.getBotRunByTask(taskId);
  if (!run || run.status !== "completed") return;
  const receipt = latest(run.id);
  if (receipt?.decision !== "returned") return;
  const prior = readCheckpoint(taskId, round - 1);
  if (!prior || prior.ownerBotId !== run.bot_id || prior.attemptId !== receipt.attempt_id) return;
  const now = Date.now();
  const changed = db.db.prepare(`UPDATE bot_runs SET status='queued', result=NULL, error=NULL,
    started_at=NULL, finished_at=NULL, updated_at=? WHERE id=? AND task_id=? AND status='completed'`)
    .run(now, run.id, taskId);
  if (changed.changes) db.updateBotAutomation(run.automation_id, { lastRunStatus: "queued", lastRunAt: now });
}
