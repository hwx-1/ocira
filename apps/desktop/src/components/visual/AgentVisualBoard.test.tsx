import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { applyTaskEvent, emptyDetail, type TaskSummary } from "../../lib/workspace-types";
import { AgentVisualBoard } from "./AgentVisualBoard";

describe("Agent execution workspace", () => {
  it("renders the priority strip, graph controls and real claim state together", () => {
    const task: TaskSummary = { id: "demo", prompt: "完成回归", workspacePath: "/demo", status: "running", createdAt: 0, updatedAt: 0 };
    let detail = applyTaskEvent(emptyDetail(true), {
      type: "dag.plan_created", plan: { goalSummary: "回归", nodes: [
        { id: "step_1", title: "等待审批的节点", expertId: "frontend", instruction: "测试", dependsOn: [] }
      ] }
    });
    detail = applyTaskEvent(detail, { type: "dag.node_update", nodeId: "step_1", status: "waiting_approval" });
    detail = applyTaskEvent(detail, { type: "ephemeral.task_published", boardTaskId: "bt_1", title: "并发回归", publisherAgentId: "step_1" });
    detail = applyTaskEvent(detail, { type: "ephemeral.task_claimed", boardTaskId: "bt_1", agentId: "agent_1", agentName: "测试 Agent" });
    const html = renderToStaticMarkup(<AgentVisualBoard task={task} detail={detail} experts={[]} pendingApprovals={[]} />);
    expect(html).toMatch(/<label class="oc-field [^"]*">[\s\S]*?<input aria-label="搜索执行节点"[^>]*class="oc-field-inner /);
    expect(html).toContain('aria-label="等待审批的节点 执行进度"');
    expect(html).toContain('aria-label="适应画布"');
    expect(html).toContain('aria-label="需要关注的节点"');
    expect(html).toContain('data-board-status="claimed"');
    expect(html).toContain("等待审批的节点");
  });

  it("uses status labels instead of duplicate progress bars for complete and pending graph nodes", () => {
    const task: TaskSummary = { id: "graph", prompt: "回归", workspacePath: "/demo", status: "running", createdAt: 0, updatedAt: 0 };
    let detail = applyTaskEvent(emptyDetail(true), {
      type: "dag.plan_created", plan: { goalSummary: "回归", nodes: [
        { id: "done", title: "已交付节点", expertId: "frontend", instruction: "测试", dependsOn: [] },
        { id: "todo", title: "等待依赖节点", expertId: "tester", instruction: "测试", dependsOn: ["done"] }
      ] }
    });
    detail = applyTaskEvent(detail, { type: "dag.node_update", nodeId: "done", status: "completed" });
    const html = renderToStaticMarkup(<AgentVisualBoard task={task} detail={detail} experts={[]} pendingApprovals={[]} />);
    expect(html).toContain('data-execution-node="done"');
    expect(html).toContain('data-execution-node="todo"');
    expect(html).toContain('aria-label="整体执行进度"');
    expect(html).not.toContain("已交付节点 执行进度");
    expect(html).not.toContain("等待依赖节点 执行进度");
    expect(html).toContain("已完成");
    expect(html).toContain("等待前置");
  });
});
