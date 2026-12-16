import type { WebSocket } from "ws";
import { TaskBotReviewParamsSchema, type TaskBotReview } from "@myagent/protocol-sdk";
import { daemonDb as db, type TaskRow } from "../db/sqlite.js";
import type { BotRuntime } from "../system/bot-runtime.js";
import { runEvidence } from "../system/bot-review.js";
import { checkForTask, validateCheckTask } from "../system/github-check.js";
import { remoteManager } from "../system/remote.js";
import { readCheckpoint } from "../system/task-checkpoint.js";

/** A phone addresses a task, never a caller-supplied Bot/run or workspace. */
function target(task: TaskRow, pairingId: string, client: WebSocket) {
  if (!task.botId || task.groupId || task.archivedAt || task.status !== "completed") return;
  const access = remoteManager.taskReviewAccess(pairingId, client, task);
  if (!access) return;
  const run = db.getBotRunByTask(task.id);
  if (!run || run.bot_id !== task.botId || run.status !== "completed") return;
  const { review, checkpoint } = runEvidence(run);
  if (!review || !checkpoint || checkpoint.round !== task.round || checkpoint.attemptId !== review.attemptId) return;
  // A historical decision stays in the desktop run log. Never attach it to a rewritten task.
  if (review.state !== "pending" && readCheckpoint(task.id)?.attemptId !== review.attemptId) return;
  const bot = db.getBot(task.botId);
  if (!bot) return;
  const source = checkpoint.gitHubCheck;
  const receipt: TaskBotReview = {
    taskId: task.id, round: task.round, botName: bot.name,
    ...review, ...access, passedChecks: checkpoint.passedChecks, totalChecks: checkpoint.totalChecks,
    delivery: checkpoint.delivery, commitSha: checkpoint.commitSha,
    ...(source && { pullRequest: { repository: source.repository, pullNumber: source.pullNumber, headSha: source.headSha } })
  };
  return { runId: run.id, receipt };
}

/** Keep the recent task window intact. Fill only explicitly requested extra slots with scoped receipts. */
export function mobileReviewRows(rows: TaskRow[], pairingId: string, client: WebSocket, extraLimit: unknown) {
  const reviews = new Map<string, TaskBotReview>();
  for (const task of rows) {
    const current = target(task, pairingId, client);
    if (current) reviews.set(task.id, current.receipt);
  }
  if (typeof extraLimit !== "number" || !Number.isSafeInteger(extraLimit) || extraLimit < 1 || extraLimit > 30) return reviews;
  let remaining = extraLimit;
  const visible = new Set(rows.map(t => t.id));
  for (const { taskId } of db.listBotReviewCandidates()) {
    if (visible.has(taskId)) continue;
    const task = db.getTask(taskId);
    const current = task && target(task, pairingId, client);
    if (!task || !current || current.receipt.state === "superseded") continue;
    visible.add(taskId);
    rows.push(task);
    reviews.set(taskId, current.receipt);
    if (--remaining === 0) break;
  }
  return reviews;
}

export async function reviewFromPhone(runtime: BotRuntime, pairingId: string | undefined, client: WebSocket, params: unknown) {
  const { taskId, attemptId, decision } = TaskBotReviewParamsSchema.parse(params);
  function current() {
    const task = db.getTask(taskId);
    const found = task && pairingId && target(task, pairingId, client);
    if (!found || !found.receipt.canReview) throw new Error("手机验收未开放或连接、任务范围已变化");
    if (found.receipt.attemptId !== attemptId) throw new Error("验收回执已变化，请刷新后核对");
    return found;
  }
  const before = current();
  if (before.receipt.state === "pending" && checkForTask(taskId)) {
    await validateCheckTask(taskId);
    // The session, scope, owner or receipt may have changed while reading GitHub.
    if (current().runId !== before.runId) throw new Error("任务已变化，请刷新后核对");
  }
  // Reuse desktop Git verification, transactional compare-and-set and notifications.
  const run = runtime.review(before.runId, attemptId, decision);
  return { ...before.receipt, ...run.review };
}
