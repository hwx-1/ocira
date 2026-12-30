import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_NODE_OUTPUT_CHARS,
  applyTaskEvent,
  applyTaskEvents,
  createEmptyTimeline,
  extractTurnResult,
  getFinalAnswer,
  groupTimelineTurns,
  isSystemNodeId,
  isTurnFinished,
  normalizeTurnStatus,
  type TimelineItem,
  type TaskTimelineEvent,
  type TaskTimelineState
} from "../task-timeline";

test("keeps the checkpoint receipt attached to its round", () => {
  const receiptSummary = "检查通过 2/2 · 任务分支 a1f5bee9";
  const ev = event(5, "task.finished", { round: 1, status: "completed", receiptSummary });
  const replay = applyTaskEvents(createEmptyTimeline(), [ev, ev]);
  assert.equal(replay.items.length, 1);
  const row = replay.items[0];
  assert.ok(row.kind === "finished");
  assert.equal(row.receiptSummary, receiptSummary);
});

test("consumes task.final_answer and falls back to task.finished.finalAnswer", () => {
  let state = applyTaskEvents(createEmptyTimeline(), [
    event(1, "task.final_answer", { round: 1, status: "completed", finalAnswer: "收口答案", sourceNodeId: "step_2" }),
    event(2, "task.finished", { round: 1, status: "completed", finalAnswer: "兜底答案" })
  ]);
  assert.equal(getFinalAnswer(state, 1), "收口答案");

  state = applyTaskEvents(state, [
    event(3, "task.follow_up", { round: 2, prompt: "继续" }),
    event(4, "task.finished", { round: 2, status: "completed", finalAnswer: "第二轮兜底答案" })
  ]);
  assert.equal(getFinalAnswer(state, 2), "第二轮兜底答案");
});

test("uses host progress on failed turns and never reuses an earlier success after delivery failed", () => {
  const start = applyTaskEvent(createEmptyTimeline(), event(1, "task.final_answer",
    { round: 1, status: "completed", finalAnswer: "已完成" }));
  for (const type of ["task.finished", "task.round_settled"]) {
    const failed = { round: 1, status: "failed", error: "检查失败", finalAnswer: "上游已完成，检查退出码 9" };
    const report = applyTaskEvent(start, event(2, type, { ...failed, finalAnswerKind: "failure_report" }));
    assert.equal(getFinalAnswer(report, 1), failed.finalAnswer);
    assert.equal(report.finished, type === "task.finished" ? "failed" : undefined);
    assert.equal(getFinalAnswer(applyTaskEvent(start, event(2, type, failed)), 1), "");
    assert.equal(getFinalAnswer(start, 1), "已完成");
  }
});

function event(
  seq: number,
  type: string,
  fields: Record<string, unknown> = {}
): TaskTimelineEvent {
  return { type, seq, ...fields };
}

function itemsOf<K extends TimelineItem["kind"]>(
  state: TaskTimelineState,
  kind: K
): Array<Extract<TimelineItem, { kind: K }>> {
  return state.items.filter((item): item is Extract<TimelineItem, { kind: K }> => item.kind === kind);
}

function plan(goalSummary = "完成任务") {
  return {
    goalSummary,
    nodes: [
      { id: "step_1", title: "实现", expertId: "coder", dependsOn: [] },
      { id: "step_2", title: "验证", expertId: "tester", dependsOn: ["step_1"] }
    ]
  };
}

test("全局 seq 去重并忽略迟到事件；无 seq 实时事件不推进高水位", () => {
  let state = createEmptyTimeline(true);
  state = applyTaskEvents(state, [
    event(2, "dag.node_update", { nodeId: "n1", status: "running", outputChunk: "a" }),
    event(3, "dag.node_update", { nodeId: "n1", status: "running", outputChunk: "b" }),
    event(2, "dag.node_update", { nodeId: "n1", outputChunk: "duplicate" }),
    event(1, "dag.node_update", { nodeId: "n1", outputChunk: "late" })
  ]);

  assert.equal(state.loaded, true);
  assert.equal(state.lastSeq, 3);
  assert.equal(state.nodes["1:n1"].output, "ab");
  assert.equal(itemsOf(state, "node").length, 1);

  state = applyTaskEvent(
    state,
    event(0, "dag.node_update", { nodeId: "n1", outputChunk: "live" })
  );
  // 测试 helper 的 0 是合法数字 seq，会被高水位忽略；无 seq 事件应直接构造。
  assert.equal(state.nodes["1:n1"].output, "ab");

  state = applyTaskEvent(state, {
    type: "dag.node_update",
    nodeId: "n1",
    outputChunk: "-realtime"
  });
  assert.equal(state.lastSeq, 3);
  assert.equal(state.nodes["1:n1"].output, "ab-realtime");

  state = applyTaskEvents(state, [
    event(10, "task.model_selected", { modelName: "m1" }),
    event(9, "dag.node_update", { nodeId: "n1", outputChunk: "stale" }),
    event(11, "dag.node_update", { nodeId: "n1", outputChunk: "c" })
  ]);
  assert.equal(state.lastSeq, 11);
  assert.equal(state.nodes["1:n1"].output, "ab-realtimec");
});

test("连续 chunk 只保留一个节点 item；跨轮及 rN_ 前缀不合并节点", () => {
  let state = createEmptyTimeline();
  state = applyTaskEvents(state, [
    event(1, "dag.node_update", {
      nodeId: "step_1",
      title: "第一轮",
      expertId: "coder",
      status: "running",
      outputChunk: "hello "
    }),
    event(2, "dag.node_update", {
      nodeId: "step_1",
      status: "completed",
      outputChunk: "world"
    }),
    event(3, "dag.node_update", {
      nodeId: "step_1",
      round: 2,
      title: "第二轮",
      expertId: "coder-2",
      status: "running",
      outputChunk: "again"
    }),
    event(4, "dag.node_update", {
      nodeId: "r3_step_1",
      title: "第三轮",
      status: "running",
      outputChunk: "round-three"
    })
  ]);

  assert.deepEqual(Object.keys(state.nodes).sort(), ["1:step_1", "2:step_1", "3:r3_step_1"]);
  assert.equal(state.nodes["1:step_1"].output, "hello world");
  assert.equal(state.nodes["1:step_1"].status, "completed");
  assert.equal(state.nodes["1:step_1"].title, "第一轮");
  assert.equal(state.nodes["2:step_1"].output, "again");
  assert.equal(state.nodes["2:step_1"].round, 2);
  assert.equal(state.nodes["3:r3_step_1"].round, 3);
  assert.equal(itemsOf(state, "node").length, 3);

  state = applyTaskEvent(state, event(5, "dag.node_update", { nodeId: "step_1", round: 1, outputChunk: "!" }));
  assert.equal(state.nodes["1:step_1"].output, "hello world!");
  assert.equal(itemsOf(state, "node").length, 3);
});

test("计划重复回放不新增计划/节点；review 关联最近同 round 计划并保留拒绝反馈", () => {
  let state = createEmptyTimeline();
  state = applyTaskEvents(state, [
    event(1, "dag.plan_created", { round: 1, plan: plan() }),
    event(2, "plan.review_required", { approvalId: "plan-approval-1", round: 1, plan: plan() }),
    event(3, "approval.required", {
      approvalId: "plan-approval-1",
      actionType: "plan.review",
      summary: "确认执行计划",
      payload: { goal: "完成任务" }
    }),
    event(4, "dag.plan_created", { round: 1, plan: plan("更新后的目标") }),
    event(5, "plan.review_resolved", {
      approvalId: "plan-approval-1",
      approved: false,
      feedback: "请补充回滚步骤",
      round: 1
    })
  ]);

  const plans = itemsOf(state, "plan");
  assert.equal(plans.length, 1);
  assert.equal(plans[0].approvalId, "plan-approval-1");
  assert.equal(plans[0].reviewStatus, "rejected");
  assert.equal(plans[0].feedback, "请补充回滚步骤");
  assert.equal(plans[0].plan.goalSummary, "更新后的目标");
  assert.equal(itemsOf(state, "node").length, 2);
  assert.equal(state.planPending, false);
  assert.deepEqual(state.approvalIds, ["plan-approval-1"]);

  const approval = itemsOf(state, "approval");
  assert.equal(approval.length, 1);
  assert.equal(approval[0].status, "rejected");
  assert.equal(approval[0].feedback, "请补充回滚步骤");

  state = applyTaskEvent(state, event(6, "plan.review_required", { approvalId: "plan-approval-2", round: 1 }));
  assert.equal(itemsOf(state, "plan")[0].reviewStatus, "pending");
  assert.equal(itemsOf(state, "plan")[0].approvalId, "plan-approval-2");
  assert.equal(state.planPending, true);
  assert.deepEqual(state.approvalIds, ["plan-approval-1", "plan-approval-2"]);
});

test("普通审批按 approvalId 解决；缺失 required 的 resolved 也生成最小卡片", () => {
  let state = createEmptyTimeline();
  state = applyTaskEvents(state, [
    event(1, "approval.required", {
      approvalId: "a1",
      actionType: "pty.execCommand",
      summary: "运行测试",
      payload: { command: "npm test" }
    }),
    event(2, "approval.resolved", {
      approvalId: "a1",
      approved: true,
      auto: true,
      reason: "policy:allow"
    }),
    event(3, "approval.resolved", {
      approvalId: "a2",
      approved: false,
      reason: "denied"
    })
  ]);

  const approvals = itemsOf(state, "approval");
  assert.equal(approvals.length, 2);
  assert.equal(approvals[0].status, "approved");
  assert.equal(approvals[0].auto, true);
  assert.equal(approvals[0].reason, "policy:allow");
  assert.deepEqual(approvals[0].payload, { command: "npm test" });
  assert.equal(approvals[1].status, "rejected");
  assert.equal(approvals[1].actionType, "");
  assert.deepEqual(approvals[1].payload, {});
  assert.deepEqual(state.approvalIds, ["a1", "a2"]);
});

test("job 按 jobId 原位更新；worktree、队列与视觉事件可归并", () => {
  let state = createEmptyTimeline();
  state = applyTaskEvents(state, [
    event(1, "job.started", { jobId: "j1", command: "pnpm test" }),
    event(2, "job.finished", { jobId: "j1", status: "failed", exitCode: 2 }),
    event(3, "worktree.committed", { branch: "feat/timeline", changedFiles: 3, diffStat: "+20 -4" }),
    event(4, "task.follow_up_queued", { prompt: "补测试", position: 1 }),
    event(5, "task.vision_analyzed", { summary: "一张截图", attachmentIds: ["img1", "img2"] })
  ]);

  const jobs = itemsOf(state, "job");
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].jobId, "j1");
  assert.equal(jobs[0].command, "pnpm test");
  assert.equal(jobs[0].status, "failed");
  assert.equal(jobs[0].exitCode, 2);
  assert.equal(jobs[0].seq, 2);

  const worktrees = itemsOf(state, "worktree");
  assert.equal(worktrees.length, 1);
  assert.equal(worktrees[0].action, "committed");
  assert.equal(worktrees[0].branch, "feat/timeline");
  assert.equal(worktrees[0].changedFiles, 3);
  assert.equal(worktrees[0].diffStat, "+20 -4");
  assert.equal(itemsOf(state, "queued")[0].prompt, "补测试");
  assert.deepEqual(itemsOf(state, "vision")[0].attachmentIds, ["img1", "img2"]);

  const deleted = applyTaskEvent(state, event(6, "task.follow_ups_changed", { reason: "deleted" }));
  assert.deepEqual(deleted.items, state.items.filter(item => item.kind !== "queued"));
  assert.equal(deleted.lastSeq, 6);
});

test("task.finished 保留结束项；新一轮 follow_up 清除 finished", () => {
  let state = createEmptyTimeline();
  state = applyTaskEvent(state, event(1, "task.finished", { status: "completed" }));
  assert.equal(state.finished, "completed");
  assert.equal(itemsOf(state, "finished").length, 1);

  state = applyTaskEvent(state, event(2, "task.follow_up", { prompt: "继续修复", round: 2 }));
  assert.equal(state.finished, undefined);
  assert.equal(itemsOf(state, "follow_up")[0].round, 2);
  assert.equal(itemsOf(state, "finished").length, 1);

  state = applyTaskEvent(state, event(3, "task.finished", { status: "failed", error: "工作树自动提交失败" }));
  assert.equal(state.finished, "failed");
  assert.equal(itemsOf(state, "finished").at(-1)?.error, "工作树自动提交失败");
  state = applyTaskEvent(state, { type: "task.follow_up", prompt: "无 seq 追问", round: 3 });
  assert.equal(state.finished, undefined);
  assert.equal(state.lastSeq, 3);
});

test("重启/终局将遗留计划与普通审批降级为 expired，不覆盖已决策状态", () => {
  let state = createEmptyTimeline();
  state = applyTaskEvents(state, [
    event(1, "plan.review_required", { approvalId: "plan_pending", round: 1, plan: plan() }),
    event(2, "approval.required", { approvalId: "cmd_pending", actionType: "pty.execCommand", summary: "run", payload: {} }),
    event(3, "plan.review_required", { approvalId: "plan_decided", round: 2, plan: plan() }),
    event(4, "plan.review_resolved", { approvalId: "plan_decided", round: 2, approved: true }),
    event(5, "plan.review_expired", { approvalId: "plan_pending", round: 1, reason: "daemon-restart" }),
    event(6, "approval.expired", { approvalId: "cmd_pending", actionType: "pty.execCommand", reason: "daemon-restart" })
  ]);

  const plans = itemsOf(state, "plan");
  assert.equal(plans.find((item) => item.approvalId === "plan_pending")?.reviewStatus, "expired");
  assert.equal(plans.find((item) => item.approvalId === "plan_decided")?.reviewStatus, "approved");
  assert.equal(itemsOf(state, "approval")[0].status, "expired");
  assert.equal(state.planPending, false);

  state = applyTaskEvent(state, event(7, "plan.review_required", { approvalId: "plan_new", round: 3, plan: plan() }));
  assert.equal(state.planPending, true);
  state = applyTaskEvent(state, event(8, "task.finished", { status: "interrupted", reason: "daemon-restart" }));
  assert.equal(itemsOf(state, "plan").find((item) => item.approvalId === "plan_new")?.reviewStatus, "expired");
  assert.equal(state.planPending, false);
});

test("计划过期同步更新同一编号的审批卡，无需等待任务结束", () => {
  const state = applyTaskEvents(createEmptyTimeline(), [
    event(1, "approval.required", { approvalId: "plan", actionType: "plan.review", payload: { round: 1 } }),
    event(2, "plan.review_required", { approvalId: "plan", round: 1, plan: plan() }),
    event(3, "approval.required", { approvalId: "other", actionType: "fs.writeFile", payload: {} }),
    event(4, "plan.review_expired", { approvalId: "plan", round: 1, reason: "daemon-restart" })
  ]);
  assert.equal(itemsOf(state, "plan")[0].reviewStatus, "expired");
  assert.deepEqual(itemsOf(state, "approval").map(item => item.status), ["expired", "pending"]);
});

test("节点输出仅保留最后 64000 字符并持续标记 truncated", () => {
  let state = createEmptyTimeline();
  const a = "a".repeat(30_000);
  const b = "b".repeat(30_000);
  const c = "c".repeat(30_000);

  state = applyTaskEvents(state, [
    event(1, "dag.node_update", { nodeId: "n1", status: "running", outputChunk: a }),
    event(2, "dag.node_update", { nodeId: "n1", status: "running", outputChunk: b }),
    event(3, "dag.node_update", { nodeId: "n1", status: "running", outputChunk: c })
  ]);

  let node = state.nodes["1:n1"];
  assert.equal(node.output.length, MAX_NODE_OUTPUT_CHARS);
  assert.equal(node.truncated, true);
  assert.equal(node.output.slice(0, 4_000), "a".repeat(4_000));
  assert.equal(node.output[4_000], "b");
  assert.ok(node.output.endsWith("c".repeat(30_000)));

  state = applyTaskEvent(state, event(4, "dag.node_update", { nodeId: "n1", outputChunk: "d".repeat(1_000) }));
  node = state.nodes["1:n1"];
  assert.equal(node.output.length, MAX_NODE_OUTPUT_CHARS);
  assert.equal(node.truncated, true);
  assert.equal(node.output[3_000], "b");
  assert.ok(node.output.endsWith("d".repeat(1_000)));
});

test("归并 thinkingChunk、phase、resultText 并按轮次切分与提取最终结果", () => {
  let state = createEmptyTimeline(true);
  state = applyTaskEvents(state, [
    event(1, "dag.node_update", {
      nodeId: "planner",
      title: "规划",
      status: "completed",
      outputChunk: "🧠 [主控强模型] 拆解计划"
    }),
    event(2, "dag.node_update", {
      nodeId: "step_1",
      title: "修改代码",
      expertId: "coder",
      status: "running",
      thinkingChunk: "先检查文件结构，",
      phase: "读取文件 src/app.ts"
    }),
    event(3, "dag.node_update", {
      nodeId: "step_1",
      status: "running",
      thinkingChunk: "再定位 bug。",
      phase: "读取文件 src/app.ts"
    }),
    event(4, "dag.node_update", {
      nodeId: "step_1",
      status: "completed",
      phase: "执行单测",
      chunkKind: "text",
      outputChunk: "已修复问题并通过测试。"
    }),
    event(5, "task.finished", { status: "completed", round: 1 }),
    event(6, "task.follow_up", { prompt: "再补充一个边界用例", round: 2 }),
    event(7, "dag.node_update", {
      nodeId: "r2_step_1",
      round: 2,
      title: "补充测试",
      expertId: "tester",
      status: "completed",
      chunkKind: "text",
      outputChunk: "已补充边界测试。"
    })
  ]);

  const step1 = state.nodes["1:step_1"];
  assert.equal(step1.thinking, "先检查文件结构，再定位 bug。");
  assert.deepEqual(step1.phases, ["读取文件 src/app.ts", "执行单测"]);
  assert.equal(step1.resultText, "已修复问题并通过测试。");
  assert.equal(isSystemNodeId("planner"), true);
  assert.equal(isSystemNodeId("step_1"), false);

  const turns = groupTimelineTurns("帮我修复登录问题", state.items);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].prompt, "帮我修复登录问题");
  assert.equal(turns[1].prompt, "再补充一个边界用例");

  const round1Result = extractTurnResult([step1]);
  assert.equal(round1Result.plain, "已修复问题并通过测试。");
});

test("远程查看的非常规终态按已结束处理，避免过程一直展开", () => {
  // 只有 running / queued 才算未结束
  assert.equal(isTurnFinished("running"), false);
  assert.equal(isTurnFinished("queued"), false);
  assert.equal(isTurnFinished("completed"), true);
  assert.equal(isTurnFinished("failed"), true);
  assert.equal(isTurnFinished("cancelled"), true);
  assert.equal(isTurnFinished("waiting_input"), true);
  // 守护进程重启打上的 interrupted 是终态，之前用白名单判断会让过程永久展开、拿不到 Markdown 回答
  assert.equal(isTurnFinished("interrupted"), true);
  assert.equal(isTurnFinished(undefined), true);

  // 中断态展示上按失败终态处理，其余原样返回
  assert.equal(normalizeTurnStatus("interrupted"), "failed");
  assert.equal(normalizeTurnStatus("waiting_input"), "waiting_input");
  assert.equal(normalizeTurnStatus(undefined), "completed");
});

test("recall drops only the recalled answers and ignores late completion", () => {
  const state = applyTaskEvents(createEmptyTimeline(), [
    { type: "task.finished", round: 1, finalAnswer: "keep", seq: 1 },
    { type: "task.follow_up", round: 2, prompt: "redacted", seq: 2 },
    { type: "task.finished", round: 2, finalAnswer: "redacted", seq: 3 },
    { type: "task.round_recalled", round: 2, throughRound: 2, seq: 4 },
    { type: "task.finished", round: 2, finalAnswer: "redacted", seq: 3 }
  ]);
  assert.equal(getFinalAnswer(state, 1), "keep");
  assert.equal(getFinalAnswer(state, 2), "");
  assert.equal(state.lastSeq, 4);
  assert.ok(!JSON.stringify(state).includes("redacted"));
});

test("queue deletion removes only its matching queued event", () => {
  const state = applyTaskEvents(createEmptyTimeline(), [
    { type: "task.follow_up_queued", prompt: "redacted", followUpId: 1, seq: 1 },
    { type: "task.follow_up_queued", prompt: "keep", followUpId: 2, seq: 2 },
    { type: "task.follow_ups_changed", reason: "deleted", followUpId: 1, seq: 3 }
  ]);
  assert.equal(state.items.length, 1);
  assert.ok(!JSON.stringify(state).includes("redacted"));
});
