import assert from "node:assert/strict";
import test from "node:test";
import { currentBotReview, reviewRequest, reviewPullUrl, reviewEvidence, validateReviewReply } from "../bot-review";
import { taskAttentionLabel } from "../../lib/format";
import { matchesTaskFilter } from "../task-project-groups";
import type { TaskBotReview, TaskSummary } from "../../lib/types";

const receipt: TaskBotReview = { taskId: "t", attemptId: "a", round: 1, state: "pending", botName: "QA",
  canReview: true, canFollowUp: false, totalChecks: 2, passedChecks: 2, delivery: "task_branch", commitSha: "c".repeat(40) };
const task = { id: "t", round: 1, status: "completed", botReview: receipt } as TaskSummary;

test("验收只指向当前任务的完成轮次，旧客户端、归档和过期回执不提供入口", () => {
  assert.equal(currentBotReview(task), receipt);
  assert.equal(taskAttentionLabel(task, []), "待验收");
  assert.equal(matchesTaskFilter(task.status, "review", "pending"), true);
  assert.equal(matchesTaskFilter(task.status, "done", "pending"), false);
  assert.equal(matchesTaskFilter(task.status, "review"), false);
  for (const changes of [{ round: 2 }, { id: "other" }, { archivedAt: 22 }, { status: "running" as const }, { botReview: undefined }]) {
    assert.equal(currentBotReview({ ...task, ...changes }), undefined);
    assert.equal(taskAttentionLabel({ ...task, ...changes }, []), null);
  }
});

test("退回待补充保留在进行中，已接受和已过期属于已结束", () => {
  const label = (state: TaskBotReview["state"]) => taskAttentionLabel({ ...task, botReview: { ...receipt, state } }, []);
  assert.equal(label("returned"), "待补充");
  assert.equal(label("superseded"), "已过期");
  assert.equal(matchesTaskFilter(task.status, "running", "returned"), true);
  assert.equal(matchesTaskFilter(task.status, "done", "returned"), false);
  assert.equal(matchesTaskFilter(task.status, "review", "returned"), false);
  for (const state of ["accepted", "superseded"] as const) {
    assert.equal(matchesTaskFilter(task.status, "done", state), true);
    assert.equal(matchesTaskFilter(task.status, "review", state), false);
  }
});

test("离线、无权限、执行中或已有决定的回执不能再次提交，决定请求没有副作用字段", () => {
  assert.deepEqual(reviewRequest(receipt, "returned", true), { taskId: "t", attemptId: "a", decision: "returned" });
  assert.equal(reviewRequest(receipt, "accepted", false), null);
  for (const changes of [{ canReview: false }, { state: "returned" as const }, { state: "accepted" as const },
    { state: "superseded" as const }, { attemptId: "" }, { delivery: "draft" as const }, { passedChecks: 1 }]) {
    assert.equal(reviewRequest({ ...receipt, ...changes }, "accepted", true), null);
  }
  const reply = { ...receipt, state: "accepted" as const, decidedAt: 1 };
  assert.equal(validateReviewReply(receipt, "accepted", reply), reply);
  for (const changes of [{ taskId: "x" }, { round: 2 }, { attemptId: "b" }, { state: "returned" as const }]) {
    assert.throws(() => validateReviewReply(receipt, "accepted", { ...reply, ...changes }), /核对/);
  }
});

test("回执展示实际检查数、任务分支和固定地址的 PR，未执行检查时不声称通过", () => {
  assert.match(reviewEvidence(receipt), /2\/2/);
  assert.match(reviewEvidence(receipt), /任务分支/);
  assert.match(reviewEvidence({ ...receipt, totalChecks: 0, passedChecks: 0 }), /未记录命令检查/);
  const pull = { repository: "hello/world", pullNumber: 7, headSha: "a".repeat(40) };
  assert.equal(reviewPullUrl(pull), "https://github.com/hello/world/pull/7");
  for (const changes of [{ pullNumber: -1 }, { repository: "a/.." }, { repository: "a.com/x/y" }, { repository: "a/x?x" },
    { headSha: "short" }, { pullNumber: 7.5 }]) assert.equal(reviewPullUrl({ ...pull, ...changes }), undefined);
});
