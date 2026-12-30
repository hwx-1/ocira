import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { NodeState } from "../../lib/workspace-types";
import { PlanChecklist } from "./PlanChecklist";

const makeNode = (patch: Partial<NodeState> & { nodeId: string; title: string; status: NodeState["status"] }): NodeState => ({
  expertId: "general-assistant",
  output: "",
  resultText: "",
  thinking: "",
  phases: [],
  ...patch
});

const SAMPLE_NODES: NodeState[] = [
  makeNode({ nodeId: "step_1", title: "核对现状并定位审批闸门代码", status: "completed", startedAt: 1000, completedAt: 99_000 }),
  makeNode({ nodeId: "step_2", title: "修复完全访问模式权限逻辑", status: "completed", startedAt: 99_000, completedAt: 266_000 }),
  makeNode({ nodeId: "step_3", title: "运行真实 typecheck 与测试验证", status: "failed", startedAt: 266_000, completedAt: 303_000 })
];

describe("PlanChecklist floating card", () => {
  it("renders a compact collapsed floating bar by default without dumping the full checklist", () => {
    const html = renderToStaticMarkup(
      <PlanChecklist
        nodes={SAMPLE_NODES}
        expertName={() => "通用助手"}
        goal="完整计划目标说明"
        variant="floating"
      />
    );
    expect(html).toContain('data-plan-floating="closed"');
    expect(html).toContain("计划");
    expect(html).toContain("2/3");
    // 优先展示异常/当前步骤标题作为单行摘要
    expect(html).toContain("运行真实 typecheck 与测试验证");
    // 收起态不渲染展开浮层与完整目标段落
    expect(html).not.toContain('role="region"');
    expect(html).not.toContain("完整计划目标说明");
  });

  it("renders the floating expanded checklist overlay when opened", () => {
    const html = renderToStaticMarkup(
      <PlanChecklist
        nodes={SAMPLE_NODES}
        expertName={() => "通用助手"}
        goal="完整计划目标说明"
        variant="floating"
        defaultOpen
      />
    );
    expect(html).toContain('data-plan-floating="open"');
    expect(html).toContain('role="region"');
    expect(html).toContain("完整计划目标说明");
    expect(html).toContain("核对现状并定位审批闸门代码");
    expect(html).toContain("修复完全访问模式权限逻辑");
    expect(html).toContain("运行真实 typecheck 与测试验证");
    expect(html).toContain("收起");
  });

  it("renders nothing when there are no plan nodes", () => {
    expect(renderToStaticMarkup(<PlanChecklist nodes={[]} expertName={() => "通用助手"} />)).toBe("");
  });

  it("preserves paused, skipped and successfully repaired steps in the shared progress count", () => {
    const nodes = [
      makeNode({ nodeId: "failed", title: "构建", status: "failed", recoveredBy: "fix" }),
      makeNode({ nodeId: "fix", title: "重新构建", status: "completed" }),
      makeNode({ nodeId: "omit", title: "可选检查", status: "failed", skipped: true, skippedByUser: true }),
      makeNode({ nodeId: "active", title: "运行测试", status: "running" })
    ];
    const html = renderToStaticMarkup(<PlanChecklist nodes={nodes} paused defaultOpen expertName={() => "验证助手"} />);
    expect(html).toContain("2/4");
    expect(html).toContain('aria-label="已修复"');
    expect(html).toContain('aria-label="已跳过"');
    expect(html).toContain('aria-label="已暂停"');
    expect(html).not.toContain('aria-label="执行中"');
  });
});
