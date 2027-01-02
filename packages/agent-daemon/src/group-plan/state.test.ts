import { inputHint } from "./instruction.js";
import { readOnlyAssignment } from "./step-scope.js";
import { nonCodeDeliverableOutputs } from "../orchestrator/delivery-contract.js";
import { describe, expect, it } from "vitest";
import { parseGroupCommand, type GroupReviewDirective } from "@myagent/protocol-sdk";
import { continuation, planSnapshot, StaleGroupPlan, transition, type GroupPlan, type PlannedWork } from "./state.js";
import { decideContinuation, type SubsequentRequest } from "./continuation.js";
import { consecutiveFailures, readReviewRecord, REVIEW_INSTRUCTIONS, reviewCorrection, revisionWork, type ReviewedStep } from "./review.js";
import { excerptReviewResult } from "../transport/runtime/group-plan-context.js";
import { validateWorkGraph } from "./schedule.js";

it("only counts adjacent matching diagnostics for the lead and the pause notice", () => {
  const exit = { cause: "execution_error", summary: "检查失败（pnpm，退出码 1）" } as const;
  const timeout = { cause: "execution_error", summary: "检查命令超时（pnpm test:scripts）" } as const;
  expect(consecutiveFailures([exit, exit], timeout)).toBe(1);
  expect(consecutiveFailures([exit, timeout], exit)).toBe(1);
  expect(consecutiveFailures([exit, timeout, timeout], timeout)).toBe(3);
  expect(consecutiveFailures([{ summary: "超时" }], undefined, "超时")).toBe(2);
  expect(consecutiveFailures([{ summary: "" }])).toBe(1);
});

const first: GroupPlan = { groupId: "team", threadId: "thread", sourceId: 1, coordinatorId: "lead", request: "layout",
  state: "executing", version: 1, reviewCount: 0, lastMessageId: 2, guidance: [] };
const reviewing = transition(first, { type: "begin_review" });
const check: PlannedWork = { key: "q", kind: "verify", botId: "qa", title: "复测", instruction: "跑测试", dependencies: [] };
const edit: PlannedWork = { ...check, key: "e", kind: "edit", botId: "dev" };
const passed = { round: 1, verdict: "PASS", body: "ok" } as const;
const work: GroupReviewDirective = { action: "work", items: [{ issue: "工具区回弹", editStepId: "e", verifyStepId: "q" }] };
function blocked(directive: GroupReviewDirective = work) {
  return transition(reviewing, { type: "block", review: { round: 1, messageId: 4, verdict: "BLOCKED", body: "见回执", directive } });
}

describe("read-only review correction", () => {
  const delivered: ReviewedStep[] = [
    { id: "e", planKind: "edit", assigneeBotId: "dev" },
    { id: "q", planKind: "verify", assigneeBotId: "qa" }
  ];
  it.each(["REVIEW: PASS", "REVIEW: BLOCKED", 'REVIEW: BLOCKED {"action":"decide"}',
    'REVIEW: BLOCKED {"action":"work","items":[{"issue":"missing","verifyStepId":"q"}]}'])(
    "leaves a valid verdict intact %s", text => expect(reviewCorrection(text, delivered)).toBeUndefined());
  it.each(["REVIEW: RETRY", "不能给出 REVIEW: PASS", "**REVIEW：BLOCKED**\nREVIEW: PASS",
    'REVIEW: BLOCKED {"action":"work","items":[{"issue":"x","verifyStepId":"e"}]}'])(
    "never turns a failed or ambiguous decision into a pass %s", text =>
      expect(reviewCorrection(text, delivered)?.blockedOnly).toBe(true));
  it("rechecks against real assignments, without copying an invalid answer into the next prompt", () => {
    expect(reviewCorrection("", delivered)?.issue).toBe("empty");
    const next = reviewCorrection("old text", delivered);
    expect(next).toMatchObject({ issue: "format", blockedOnly: false });
    expect(next?.prompt).toContain('"verifyStepId":["q"]');
    expect(next?.prompt).not.toContain("old text");
    expect(reviewCorrection("old text", [delivered[0]!])?.prompt).toContain('"verifyStepId":["e"]');
  });
});

describe("group plan transitions", () => {
  it("retains the review and resumes the existing plan via one revision, never a generic resume", () => {
    const plan = blocked();
    expect(continuation(plan)).toBe("repair");
    expect(() => transition(plan, { type: "resume" })).toThrow(StaleGroupPlan);
    expect(() => transition(plan, { type: "pause", reason: "manual" })).toThrow(StaleGroupPlan);
    const next = transition(plan, { type: "revise", steps: [edit, check] });
    expect(next).toMatchObject({ state: "executing", version: 4, lastReview: plan.lastReview, reviewCount: 1 });
    const second = transition(next, { type: "begin_review" });
    expect(() => transition(second, { type: "accept", review: passed })).toThrow(StaleGroupPlan);
    const complete = transition(second, { type: "accept", review: { ...passed, round: 2 } });
    expect(complete).toMatchObject({ state: "completed", version: 6, reviewCount: 2 });
    expect(() => transition(complete, { type: "cancel" })).toThrow(StaleGroupPlan);
    expect(() => transition(transition(first, { type: "cancel" }), { type: "resume" })).toThrow(StaleGroupPlan);
    expect(plan.state).toBe("paused");
    expect(planSnapshot(plan)).toEqual({ groupId: "team", threadId: "thread", sourceId: 1, version: 3,
      state: "paused", reviewCount: 1, continuation: "repair" });
  });

  it.each([["manual", "resume"], ["restart", "resume"], ["authorization", "resume"], ["dispatch", "resume"],
    ["invalid_review", "review"], ["invalid_delivery", "inspect"], ["execution_failed", "retry"]] as const)(
    "derives the next action from %s and never revives a previous blocker", (reason, result) => {
      const resumed = transition(blocked(), { type: "revise", steps: [edit] });
      const offset = transition(resumed, { type: "pause", reason });
      expect(continuation(offset)).toBe(result);
      if (result === "inspect") expect(() => transition(offset, { type: "resume" })).toThrow(StaleGroupPlan);
      else expect(transition(offset, { type: "resume" }).state).toBe("executing");
    });

  it("keeps a verification-only round read-only and a decision pending until a choice is supplied", () => {
    const verify = blocked({ action: "work", items: [{ issue: "复测", verifyStepId: "q" }] });
    expect(continuation(verify)).toBe("verify");
    expect(() => transition(verify, { type: "revise", steps: [edit] })).toThrow(StaleGroupPlan);
    expect(() => transition(blocked(), { type: "revise", steps: [edit], verifyOnly: true })).toThrow(StaleGroupPlan);
    expect(transition(verify, { type: "revise", steps: [check] }).state).toBe("executing");
    const choose = blocked({ action: "decide" });
    expect(() => transition(choose, { type: "revise", steps: [edit] })).toThrow(StaleGroupPlan);
    expect(transition(choose, { type: "revise", steps: [check], guidance: { content: "选 A", messageId: 5 } }).state)
      .toBe("executing");
    expect(continuation({ ...verify, lastReview: undefined })).toBe("inspect");
    expect(continuation({ ...verify, reviewCount: 2 })).toBe("inspect");
  });

  it("invalidates interrupted reviews and restricts automatic retry to the first review", () => {
    const interrupted = transition(reviewing, { type: "interrupt_review" });
    expect(() => transition(interrupted, { type: "accept", review: passed })).toThrow(StaleGroupPlan);
    const retry = { ...passed, verdict: "RETRY" as const };
    const executing = transition(reviewing, { type: "retry", stepId: "x", review: retry });
    const second = transition(executing, { type: "begin_review" });
    expect(() => transition(second, { type: "retry", stepId: "x", review: { ...retry, round: 2 } })).toThrow(StaleGroupPlan);
  });
});

describe("continuation intent", () => {
  const decide = (plan: GroupPlan, content: string, pending: SubsequentRequest[] = [], owner = "me") =>
    decideContinuation({ plan, content, command: parseGroupCommand(content), pending, owner, messageId: 8,
      authorized: !!owner, leadId: "lead" });
  it("only reuses same-owner corrections and preserves new objectives", () => {
    const plan = blocked();
    const note = { messageId: 5, content: "开始消除工具区回弹", authorId: "me" };
    expect(decide(plan, "开始", [note])).toEqual({ kind: "revise", verifyOnly: false,
      guidance: { messageId: 5, content: note.content } });
    expect(decide(plan, "开始", [{ ...note, authorId: "other" }])).toEqual({ kind: "route" });
    expect(decide(plan, "开始", [{ ...note, content: "@dev " + note.content }])).toEqual({ kind: "route" });
    expect(decide(plan, "开始复测登录流程")).toEqual({ kind: "route" });
    expect(decide(plan, "只复测")).toMatchObject({ kind: "revise", verifyOnly: true });
    expect(decide(plan, "开始", [], "")).toEqual({ kind: "notice", reason: "denied" });
    expect(decide({ ...plan, coordinatorId: "changed" }, "继续")).toEqual({ kind: "notice", reason: "denied" });
  });
  it("never replays completed work or treats a bare start as a choice", () => {
    const decision = blocked({ action: "decide" });
    expect(decide(decision, "开始")).toEqual({ kind: "notice", reason: "decide" });
    expect(decide(decision, "开始", [{ messageId: 6, content: "选 B", authorId: "me" }]))
      .toMatchObject({ kind: "revise", guidance: { messageId: 6, content: "选 B" } });
    expect(decide(transition(reviewing, { type: "accept", review: passed }), "开始")).toEqual({ kind: "notice", reason: "ended" });
    expect(decide(first, "开始")).toEqual({ kind: "notice", reason: "executing" });
    expect(decide(reviewing, "继续")).toEqual({ kind: "notice", reason: "reviewing" });
  });
});

describe("reviewed assignments", () => {
  const members = ["dev", "designer", "qa", "qa2"];
  const rows: ReviewedStep[] = members.map((assigneeBotId, i) =>
    ({ id: ["e", "e2", "q", "q2"][i]!, assigneeBotId, planKind: i < 2 ? "edit" : "verify" }));
  const read = (directive: unknown) => readReviewRecord("No keywords.\nREVIEW: BLOCKED " + JSON.stringify(directive), 1, 4, rows);
  it("coalesces findings by original owner, with all repaired branches upstream of each verification", () => {
    const review = read({ action: "work", items: [
      { issue: "a", editStepId: "e", verifyStepId: "q" }, { issue: "b", editStepId: "e", verifyStepId: "q" },
      { issue: "c", editStepId: "e2", verifyStepId: "q2" }, { issue: "d", verifyStepId: "q" }
    ] });
    const plan = { ...blocked(), lastReview: review };
    const steps = revisionWork(plan, rows);
    expect(steps.map(s => s.botId)).toEqual(members);
    expect(steps[0]?.instruction).toContain('["a","b"]');
    expect(steps[2]?.instruction).toContain('["a","b","d"]');
    for (const step of steps.slice(2)) expect(step.dependencies).toEqual(steps.slice(0, 2).map(s => s.key));
    expect(revisionWork(plan, rows.slice(1))).toEqual([]);
    expect(revisionWork(plan, rows, true).map(s => s.botId)).toEqual(["qa", "qa2"]);
    expect(readReviewRecord("仍需修复并复测\nREVIEW: BLOCKED", 1, 4, rows)?.directive).toEqual({ action: "plan" });

    // Design/PRD/doc-only revision without verifyStepId produces only the edit step (no forced terminal verify).
    const docReview = read({ action: "work", items: [{ issue: "补齐 480px 空态设计", editStepId: "e2" }] });
    expect(docReview?.directive).toEqual({ action: "work", items: [{ issue: "补齐 480px 空态设计", editStepId: "e2" }] });
    const docPlan = { ...blocked(), lastReview: docReview };
    expect(revisionWork(docPlan, rows)).toEqual([
      expect.objectContaining({ botId: "designer", kind: "edit", dependencies: [] })
    ]);
    expect(revisionWork(docPlan, rows, true)).toEqual([]);
  });
  it("refuses foreign, mismatched, ambiguous or cyclic references", () => {
    for (const [editStepId, verifyStepId] of [["q", "e"], ["x", "q"], ["e", "dev"], ["e", "e"]]) {
      expect(read({ action: "work", items: [{ issue: "issue", editStepId, verifyStepId }] })).toBeUndefined();
    }
    expect(() => validateWorkGraph([edit, edit])).toThrow();
    expect(() => validateWorkGraph([{ ...edit, dependencies: ["q"] }, { ...check, dependencies: ["e"] }])).toThrow();
    expect(() => validateWorkGraph([{ ...check, dependencies: ["foreign"] }])).toThrow();
  });
});

it.each([inputHint(["edit.md"]), '必需输入文件：["edit.md"]'])("does not classify input hints as actions or hide outputs after %s", hint => {
  const instruction = "只读检查现有实现，不修改文件。\n" + hint;
  expect(readOnlyAssignment("盘点", instruction)?.kind).toBe("analysis");
  expect(readOnlyAssignment("盘点", instruction + '\n必交文件：["report.md"]')).toBeUndefined();
  expect(readOnlyAssignment("检查开发环境", "检查本机环境，不修改项目文件\n" + hint)?.kind).toBe("verify");
});

it("keeps design/PRD deliverable steps as edit even when they say 不修改业务代码, and classifies non-code deliverable outputs", () => {
  expect(readOnlyAssignment("群聊 UI 设计复核", "复核现有布局并交付设计规范与交互原型，不修改业务代码。")).toBeUndefined();
  expect(readOnlyAssignment("架构方案评审", "核查现状并输出架构文档与接口契约，不修改业务代码。")).toBeUndefined();
  expect(readOnlyAssignment("只读代码盘点", "盘点现有组件并输出结论，不修改业务代码。")).toMatchObject({ kind: "analysis" });

  expect(nonCodeDeliverableOutputs([
    "design/group-chat/index.html",
    "design/group-chat/screens/01-desktop.svg",
    "design/group-chat/handoff.md",
    "design/group-chat/design-tokens.json"
  ])).toBe(true);
  expect(nonCodeDeliverableOutputs(["docs/group-chat-simplification-prd.md"])).toBe(true);
  expect(nonCodeDeliverableOutputs(["apps/desktop/src/App.tsx"])).toBe(false);
  expect(nonCodeDeliverableOutputs(["design/handoff.md", "src/components/Chat.tsx"])).toBe(false);
  expect(nonCodeDeliverableOutputs([])).toBe(false);
});

it("preserves both leading deliverable tables and trailing verification summaries in review excerpts and guides batch/git reviews cleanly", () => {
  const short = "MATCH=91 MISMATCH=0 MISSING=0";
  expect(excerptReviewResult(short)).toBe(short);

  const head = "## 提交分组\n| SHA | 内容 |\n| e95da18 | feat |\n";
  const tail = "\n## 验证结果\nMATCH=91 MISMATCH=0 MISSING=0\nFOUNDATION_STATUS: READY";
  const long = head + "x".repeat(6000) + tail;
  const excerpt = excerptReviewResult(long, 4000);
  expect(excerpt.length).toBeLessThanOrEqual(4000);
  expect(excerpt).toContain("e95da18");
  expect(excerpt).toContain("MATCH=91 MISMATCH=0 MISSING=0");
  expect(excerpt).toContain("评审长度限制已省略");

  expect(REVIEW_INSTRUCTIONS).toContain("receipt.observedTools");
  expect(REVIEW_INSTRUCTIONS).toContain("receipt.checks");
  expect(REVIEW_INSTRUCTIONS).toContain("MATCH=N");
  expect(REVIEW_INSTRUCTIONS).toContain("禁止仅因正文未逐条展开");
});
