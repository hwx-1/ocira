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

test("preserves stage followUp and waiting_input questions across replay and drops on recall", () => {
  const followUp = {
    stage: { title: "阶段 1 完成", completed: ["更新协议"], remaining: "阶段 2：网页端", paused: true },
    question: "接下来希望先推进哪一步？",
    nextSteps: [{ label: "继续网页端", prompt: "继续实现网页端阶段卡片", kind: "continue" }]
  };
  const input = {
    requestId: "00000000-0000-4000-8000-000000000001",
    round: 2,
    sections: [{ nodeId: "step_1", summary: "阶段完成", completed: ["后端已完成"], questions: [{ question: "继续？", options: ["继续", "暂停"] }] }]
  };
  let state = applyTaskEvents(createEmptyTimeline(), [
    { type: "task.finished", round: 1, status: "completed", finalAnswer: "阶段 1 完成", followUp, seq: 1 },
    { type: "task.follow_up", round: 2, prompt: "继续", seq: 2 },
    { type: "task.finished", round: 2, status: "waiting_input", input, seq: 3 }
  ]);
  assert.equal(state.followUps[1].stage.title, "阶段 1 完成");
  assert.equal(state.followUps[1].nextSteps[0].label, "继续网页端");
  assert.equal(state.input.requestId, input.requestId);
  assert.equal(state.input.sections[0].completed[0], "后端已完成");

  state = applyTaskEvents(state, [{ type: "task.round_recalled", round: 2, throughRound: 2, seq: 4 }]);
  assert.equal(state.followUps[1].stage.title, "阶段 1 完成");
  assert.equal(state.input, undefined);
});
