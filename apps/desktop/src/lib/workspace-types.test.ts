import { describe, expect, it } from "vitest";
import { applyTaskEvent, emptyDetail, getNodeResultText, isSystemNodeId, stripStatusBanners } from "./workspace-types";

describe("workspace-types task timeline reducer", () => {
  it("tracks thinking, phased tool progress, and clean final result separately", () => {
    let detail = emptyDetail(true);
    detail = applyTaskEvent(detail, {
      seq: 1,
      type: "dag.plan_created",
      plan: {
        goalSummary: "修复展示问题",
        nodes: [{ id: "step_1", title: "分析代码", expertId: "expert-coder", instruction: "分析", dependsOn: [] }]
      }
    });
    detail = applyTaskEvent(detail, {
      seq: 2,
      type: "dag.node_update",
      nodeId: "step_1",
      expertId: "expert-coder",
      title: "分析代码",
      status: "running",
      chunkKind: "status",
      outputChunk: "\n▶ [启动节点 step_1: 分析代码] 分配专家: 编码专家\n"
    });
    detail = applyTaskEvent(detail, {
      seq: 3,
      type: "dag.node_update",
      nodeId: "step_1",
      expertId: "expert-coder",
      status: "running",
      thinkingChunk: "先检查 TaskThread 的折叠逻辑"
    });
    detail = applyTaskEvent(detail, {
      seq: 4,
      type: "dag.node_update",
      nodeId: "step_1",
      expertId: "expert-coder",
      status: "running",
      phase: "读取文件 apps/desktop/src/components/TaskThread.tsx"
    });
    detail = applyTaskEvent(detail, {
      seq: 5,
      type: "dag.node_update",
      nodeId: "step_1",
      expertId: "expert-coder",
      status: "running",
      chunkKind: "text",
      outputChunk: "已完成修复：\n1. 结果直接展示\n2. 过程默认折叠"
    });
    detail = applyTaskEvent(detail, {
      seq: 6,
      type: "dag.node_update",
      nodeId: "step_1",
      expertId: "expert-coder",
      status: "completed",
      chunkKind: "status",
      outputChunk: "\n✅ [节点完成 step_1]\n"
    });

    const node = detail.nodes.step_1;
    expect(node.thinking).toBe("先检查 TaskThread 的折叠逻辑");
    expect(node.phases).toEqual(["读取文件 apps/desktop/src/components/TaskThread.tsx"]);
    expect(getNodeResultText(node)).toBe("已完成修复：\n1. 结果直接展示\n2. 过程默认折叠");
  });

  it("extracts clean result text from legacy task events without chunkKind", () => {
    const legacyRaw = [
      "▶ [启动节点 step_1: 调研] 分配专家: 架构师",
      "这是最终的调研结论。",
      "- 结论一",
      "✅ [节点完成 step_1]"
    ].join("\n");
    expect(stripStatusBanners(legacyRaw)).toBe("这是最终的调研结论。\n- 结论一");
  });

  it("identifies system orchestrator nodes across follow-up rounds", () => {
    expect(isSystemNodeId("planner")).toBe(true);
    expect(isSystemNodeId("r2_planner")).toBe(true);
    expect(isSystemNodeId("summary")).toBe(true);
    expect(isSystemNodeId("r3_orchestrator-error")).toBe(true);
    expect(isSystemNodeId("step_1")).toBe(false);
    expect(isSystemNodeId("r2_step_1")).toBe(false);
  });

  it("keeps an interview distinct from delivery until the next user turn", () => {
    let detail = applyTaskEvent(emptyDetail(true), { type: "task.finished", status: "waiting_input" });
    expect(detail.finished).toBe("waiting_input");
    detail = applyTaskEvent(detail, { type: "task.follow_up", prompt: "全部按推荐", round: 2 });
    expect(detail.finished).toBeUndefined();
    detail = applyTaskEvent(detail, { type: "task.finished", status: "completed" });
    expect(detail.items.filter((item) => item.kind === "finished")).toEqual([
      { kind: "finished", status: "waiting_input" }, { kind: "finished", status: "completed" }
    ]);
  });

  it("settles lingering running nodes when task.finished arrives", () => {
    let detail = emptyDetail(true);
    detail = applyTaskEvent(detail, {
      seq: 1,
      type: "dag.plan_created",
      plan: {
        goalSummary: "调研差异",
        nodes: [{ id: "step_1", title: "调研", expertId: "general-assistant", instruction: "调研", dependsOn: [] }]
      }
    });
    detail = applyTaskEvent(detail, {
      seq: 2,
      type: "dag.node_update",
      nodeId: "step_1",
      expertId: "general-assistant",
      status: "running",
      phase: "执行命令",
      timestamp: 1000
    });
    detail = applyTaskEvent(detail, {
      seq: 3,
      type: "task.finished",
      status: "completed",
      timestamp: 2000
    });
    expect(detail.nodes.step_1.status).toBe("completed");
    expect(detail.nodes.step_1.completedAt).toBe(2000);
    expect(detail.nodes.step_1.steps?.[0]?.endedAt).toBe(2000);
  });
});
