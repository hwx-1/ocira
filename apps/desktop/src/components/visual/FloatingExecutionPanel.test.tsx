import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { applyTaskEvent, emptyDetail, type TaskSummary } from "../../lib/workspace-types";
import { FloatingExecutionPanel } from "./FloatingExecutionPanel";
import { AgentClaimMap } from "./AgentClaimMap";

const task: TaskSummary = { id: "demo", prompt: "界面回归", workspacePath: "/demo", status: "running", createdAt: 0, updatedAt: 0 };

describe("floating execution view", () => {
  it("renders both views inside one named non-modal panel and unmounts the idle board", () => {
    const render = (open: boolean) => renderToStaticMarkup(<FloatingExecutionPanel
      open={open} task={task} detail={undefined} experts={[]} pendingApprovals={[]} onClose={() => {}} />);
    const open = render(true);
    expect(open).toContain("data-execution-overlay");
    expect(open).not.toContain("aria-modal");
    expect(open).toContain("协作流程图");
    expect(open).toContain("Agent 认领图");
    expect(open).toContain("正在同步执行事件");
    expect(open).not.toContain(">卡片<");
    expect(render(false)).toBe("");
  });

  it("opens the board as a draggable floating window with collapse controls", () => {
    const html = renderToStaticMarkup(<FloatingExecutionPanel
      open task={task} detail={undefined} experts={[]} pendingApprovals={[]}
      onClose={() => {}} onMinimize={() => {}} />);
    expect(html).toContain('data-display="board"');
    expect(html).toContain("oc-flow-titlebar");
    // 浮窗标题栏用于拖动浮窗本身，不再充当系统窗口拖动区。
    expect(html).not.toContain("data-tauri-drag-region");
    expect(html).toContain("收起为小窗");
    expect(html).toContain("返回对话 (Esc)");
  });

  it("auto-reveals a compact activity summary without mounting the graph or echoing private tool output", () => {
    let detail = applyTaskEvent(emptyDetail(true), {
      type: "dag.plan_created", plan: { nodes: [{ id: "step_1", title: "检查变更" }] }
    });
    detail = applyTaskEvent(detail, {
      type: "dag.node_update", nodeId: "step_1", status: "running", outputChunk: "secret stdout", thinkingChunk: "private reasoning"
    });
    const html = renderToStaticMarkup(<FloatingExecutionPanel
      open task={task} detail={detail} experts={[]} pendingApprovals={[]} onClose={() => {}} onInspect={() => {}} />);
    expect(html).toContain('data-display="activity"');
    expect(html).toContain("检查变更");
    expect(html).toContain("查看协作");
    expect(html).not.toContain("secret stdout");
    expect(html).not.toContain("private reasoning");
    expect(html).not.toContain("搜索执行节点");
  });

  it("distinguishes assignment, claim, and actual execution", () => {
    let detail = applyTaskEvent(emptyDetail(true), {
      type: "ephemeral.task_published", boardTaskId: "delegated", title: "回归验证",
      publisherAgentId: "lead", assigneeAgentId: "worker"
    });
    const render = () => renderToStaticMarkup(<AgentClaimMap swarm={detail.swarm!} detail={detail} />);
    expect(render()).toContain("待 worker 认领");
    detail = applyTaskEvent(detail, { type: "ephemeral.task_claimed", boardTaskId: "delegated", agentId: "worker", agentName: "测试 Agent" });
    expect(render()).toContain("已认领 · 等待执行");
    expect(render()).toContain("测试 Agent");
    detail = applyTaskEvent(detail, { type: "ephemeral.task_started", boardTaskId: "delegated", agentId: "worker", agentName: "测试 Agent" });
    expect(render()).toContain('data-claim-state="running"');
  });
});
