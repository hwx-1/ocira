import { describe, expect, it } from "vitest";
import { emptyDetail, type NodeState } from "../../lib/workspace-types";
import { rewriteProgress } from "./rewrite-progress";

describe("⌘K progress", () => {
  const node: NodeState = {
    nodeId: "n", title: "t", expertId: "general", status: "running",
    steps: [{ kind: "text", text: "private body", startedAt: 1 }],
    output: "", resultText: "", thinking: "", phases: []
  };
  const detail = { ...emptyDetail(true), nodes: { n: node } };
  it("uses live activity without content or additional requests", () => {
    expect(rewriteProgress("queued", undefined, false)).toBe("排队中");
    expect(rewriteProgress("running", detail, false)).toBe("正在撰写回复");
    expect(rewriteProgress("running", detail, true)).toBe("等待你的审批");
    expect(rewriteProgress("running", { ...detail, finished: "completed" }, false)).toBe("任务已完成");
  });
  it("identifies retry, verification and compaction rather than reporting model thinking", () => {
    const current = (patch: Partial<NodeState>) =>
      rewriteProgress("running", { ...detail, nodes: { n: { ...node, ...patch } } }, false);
    expect(current({ modelRetry: { phase: "request", attempt: 1, limit: 3, delayMs: 100, reason: "arbitrary" } })).toBe("自动重试 1/3");
    expect(current({ isVerificationStep: true })).toBe("正在验证改动");
    expect(current({ contextCompacting: true })).toBe("正在整理上下文");
  });
});
