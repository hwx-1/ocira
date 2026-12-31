import { expect, it, vi } from "vitest";
import type { BotRow } from "../../db/sqlite.js";
import { transition, type GroupPlan } from "../../group-plan/state.js";
import type { ReviewedStep } from "../../group-plan/review.js";
import { reviewAssignments, revisionAssignments } from "./group-review-assignments.js";

// Keep the real expert capability check and role/step validation.
vi.mock("../../experts/loader.js", async () => ({
  hasCapability: (await import("../../experts/router.js")).hasCapability,
  expertRegistry: { getExpert: (id: string) => id === "missing" ? undefined :
    { capabilities: id === "product" ? ["read", "code"] : ["code", "terminal"] } }
}));

const bots = ["product", "tech", "other"].map(id => ({
  id, name: id, enabled: 1, agent_runner: "builtin", expert_id: id
} as BotRow));
const candidates = bots.map(bot => bot.id);
const rows: ReviewedStep[] = bots.map(bot => ({ id: bot.id + "-edit", assigneeBotId: bot.id, planKind: "edit" }));
const product = { issue: "补截图清单", editStepId: "product-edit", verifyStepId: "product-edit" };
const tech = { issue: "运行定位回归", verifyStepId: "tech-edit" };
const blocked = (items = [product, tech]): GroupPlan => ({
  groupId: "team", threadId: "thread", sourceId: 913, coordinatorId: "lead", request: "浮层文档",
  state: "paused", pauseReason: "blocked", version: 5, reviewCount: 1, lastMessageId: 13, guidance: [],
  lastReview: { verdict: "BLOCKED", round: 1, body: "尚待补齐", directive: { action: "work", items } }
});
const response = (items = [product, tech]) => '未通过\nREVIEW: BLOCKED ' + JSON.stringify({ action: "work", items });

it("separates code and terminal eligibility, correcting a bad review without replaying untrusted content", () => {
  const scope = reviewAssignments(rows, bots, "lead");
  expect(scope.direction).toContain('"editStepId":["product-edit","tech-edit","other-edit"]');
  expect(scope.direction).toContain('"verifyStepId":["tech-edit","other-edit"]');
  const correction = scope.correction(response());
  expect(correction).toMatchObject({ issue: "references", blockedOnly: true });
  expect(correction?.prompt).toContain("只读补验");
  expect(correction?.prompt).not.toContain(product.issue);
  expect(scope.unavailable(response())).toBe(true);
  expect(scope.correction(response([{ ...product, verifyStepId: tech.verifyStepId }, tech]))).toBeUndefined();
  expect(scope.correction("REVIEW: PASS")).toBeUndefined();
});

it("never falls back to edit references when the plan has a dedicated verification step", () => {
  const explicit: ReviewedStep[] = [...rows, { id: "verify", planKind: "verify", assigneeBotId: "product" }];
  const scope = reviewAssignments(explicit, bots, "lead");
  expect(scope.direction).toContain('"verifyStepId":[]');
  expect(scope.correction(response())?.blockedOnly).toBe(true);
  expect(revisionAssignments(blocked(), explicit, bots, candidates, false).work).toEqual([]);
});

it.each([false, true])("combines only verification with the original selected technical owner (verifyOnly=%s)", verifyOnly => {
  const plan = blocked();
  const { work, notice } = revisionAssignments(plan, rows, bots, candidates, verifyOnly);
  expect(work.map(step => [step.kind, step.botId])).toEqual(verifyOnly ?
    [["verify", "tech"]] : [["edit", "product"], ["verify", "tech"]]);
  expect(work.at(-1)?.instruction).toContain(product.issue);
  expect(work.at(-1)?.instruction).toContain(tech.issue);
  expect(work.at(-1)?.dependencies).toEqual(verifyOnly ? [] : ["repair-0"]);
  expect(notice).toContain("product");
  expect(notice).toContain("tech");
  expect(transition(plan, { type: "revise", steps: work, verifyOnly })).toMatchObject({ sourceId: 913, state: "executing" });
  expect(plan).toEqual(blocked());
});

it("requires a unique already-selected verifier, keeps both owners within scope and excludes unavailable members", () => {
  const assign = (plan = blocked(), members = bots, allowed = candidates) => revisionAssignments(plan, rows, members, allowed, false);
  expect(() => assign(blocked([product]))).toThrow(/Bot 设置.*继续/u);
  expect(() => assign(blocked([product, tech, { ...tech, verifyStepId: "other-edit" }]))).toThrow(/唯一/u);
  for (const allowed of [["tech"], ["product", "other"]]) expect(() => assign(blocked(), bots, allowed)).toThrow(/派发范围/u);
  for (const change of [{ enabled: 0 }, { agent_runner: "codex" } as const, { expert_id: "missing" }]) {
    expect(() => assign(blocked(), bots.map(bot => bot.id === "product" ? { ...bot, ...change } : bot))).toThrow(/执行器|专家不可用/u);
  }
  expect(assign(blocked([tech])).notice).toBeUndefined();
  expect(assign({ ...blocked(), reviewCount: 2 }).work).toEqual([]);
});
