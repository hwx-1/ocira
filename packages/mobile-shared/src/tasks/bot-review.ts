import type { TaskBotReview, TaskSummary } from "../lib/types";

export const REVIEW_CAPABILITY = "remote.task-review.v1";
export type ReviewDecision = "accepted" | "returned";

export function currentBotReview(task: Pick<TaskSummary, "id" | "status" | "botReview" | "archivedAt"> & { round?: number }) {
  const review = task.botReview;
  if (task.archivedAt || task.status !== "completed" || !review || review.taskId !== task.id ||
    review.round !== task.round || !review.attemptId) return;
  return review;
}

export function reviewRequest(receipt: TaskBotReview, decision: ReviewDecision, connected: boolean) {
  if (!connected || !receipt.canReview || receipt.state !== "pending" ||
    receipt.passedChecks !== receipt.totalChecks || !receipt.taskId || !receipt.attemptId ||
    !receipt.delivery || receipt.delivery === "draft" ||
    (receipt.delivery === "task_branch" && !receipt.commitSha)) return null;
  return { taskId: receipt.taskId, attemptId: receipt.attemptId, decision };
}

export function validateReviewReply(receipt: TaskBotReview, decision: ReviewDecision, reply?: TaskBotReview) {
  if (!reply || reply.taskId !== receipt.taskId || reply.round !== receipt.round ||
    reply.attemptId !== receipt.attemptId || reply.state !== decision) {
    throw new Error("回执与当前任务不一致，请刷新后核对。");
  }
  return reply;
}

export function reviewPullUrl(pull: TaskBotReview["pullRequest"]) {
  if (!pull || !Number.isSafeInteger(pull.pullNumber) || pull.pullNumber < 1 || !/^[a-f0-9]{40}$/i.test(pull.headSha) ||
    !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i.test(pull.repository) ||
    /^\.{1,2}$/.test(pull.repository.split("/")[1])) return;
  return `https://github.com/${pull.repository}/pull/${pull.pullNumber}`;
}

export function reviewEvidence(receipt: TaskBotReview) {
  const location = receipt.delivery === "applied" ? "已应用到工作区" :
    receipt.delivery === "task_branch" ? "任务分支" :
    receipt.delivery === "workspace" ? "当前工作区" : "草稿";
  const checks = receipt.totalChecks
    ? `命令检查通过 ${receipt.passedChecks}/${receipt.totalChecks}`
    : "未记录命令检查";
  return `${location} · ${checks}`;
}
