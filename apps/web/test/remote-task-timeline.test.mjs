import assert from "node:assert/strict";
import { test } from "node:test";
import { applyTaskEvents, createEmptyTimeline } from "../src/lib/remote-task-timeline.ts";

test("keeps the checkpoint receipt attached to its round", () => {
  const receiptSummary = "检查通过 2/2 · 任务分支 a1f5bee9";
  const ev = { type: "task.finished", taskId: "t", round: 1, seq: 5, status: "completed", receiptSummary };
  const replay = applyTaskEvents(createEmptyTimeline(), [ev, ev]);
  assert.equal(replay.items.length, 1);
  assert.equal(replay.items[0].receiptSummary, receiptSummary);
});

test("keeps the final failure reason even if the model produced a result", () => {
  const error = "工作树自动提交失败";
  const replay = applyTaskEvents(createEmptyTimeline(), [
    { type: "task.finished", taskId: "task", seq: 1, status: "failed", error }
  ]);
  assert.equal(replay.items.at(-1).error, error);
});

test("restart expires the plan and its approval together, preserving decisions and the interrupted turn", () => {
  const events = [
    { type: "approval.required", approvalId: "a", actionType: "plan.review", payload: { round: 1 } },
    { type: "plan.review_required", approvalId: "a", round: 1, plan: { goalSummary: "Plan", nodes: [] } },
    { type: "approval.required", approvalId: "b", actionType: "fs.writeFile" },
    { type: "approval.resolved", approvalId: "b", approved: true },
    { type: "plan.review_expired", approvalId: "a", round: 1, reason: "daemon-restart" }
  ].map((event, i) => ({ ...event, seq: i + 1, taskId: "task" }));
  const replay = applyTaskEvents(createEmptyTimeline(), events);
  assert.equal(replay.planPending, false);
  assert.equal(replay.items.find(item => item.kind === "plan").reviewStatus, "expired");
  assert.deepEqual(replay.items.filter(item => item.kind === "approval").map(item => item.status), ["expired", "approved"]);
  const done = applyTaskEvents(replay, [
    { type: "task.finished", taskId: "task", seq: 6, status: "interrupted", reason: "daemon-restart" }
  ]);
  assert.equal(done.finished, "interrupted");
  assert.equal(done.items.at(-1).status, "interrupted");
});

test("a recall keeps earlier answers and prevents a late result from resurfacing", () => {
  const replay = applyTaskEvents(createEmptyTimeline(), [
    { type: "task.finished", round: 1, finalAnswer: "keep", seq: 1 },
    { type: "task.follow_up", round: 2, prompt: "redacted", seq: 2 },
    { type: "task.finished", round: 2, finalAnswer: "redacted", seq: 3 },
    { type: "task.round_recalled", round: 2, throughRound: 2, seq: 4 },
    { type: "task.finished", round: 2, finalAnswer: "redacted", seq: 3 }
  ]);
  assert.equal(replay.finalAnswers[1].text, "keep");
  assert.equal(replay.lastSeq, 4);
  assert.ok(!JSON.stringify(replay).includes("redacted"));
});
