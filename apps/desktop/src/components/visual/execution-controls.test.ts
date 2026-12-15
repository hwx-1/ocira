import { describe, expect, it } from "vitest";
import { clampGraphZoom, matchesExecutionNode } from "./execution-controls";

const node = { status: "waiting_approval", round: 2, title: "Review changes", agentName: "前端 Agent", nodeId: "r2_step_1", latestPhase: "验证" };
describe("execution controls", () => {
  it("combines status, round and cross-field case-insensitive search", () => {
    expect(matchesExecutionNode(node, "approval", 2, "review 前端 验证")).toBe(true);
    expect(matchesExecutionNode(node, "active", null, "R2_STEP_1")).toBe(true);
    expect(matchesExecutionNode(node, "failed", 2, "review")).toBe(false);
    expect(matchesExecutionNode(node, "approval", 1, "")).toBe(false);
    expect(matchesExecutionNode(node, "all", null, "absent")).toBe(false);
  });
  it("limits chart zoom and avoids fractional rounding drift", () => {
    expect(clampGraphZoom(1.2 + 0.1)).toBe(1.3);
    expect(clampGraphZoom(0)).toBe(.4);
    expect(clampGraphZoom(2)).toBe(1.6);
  });
});
