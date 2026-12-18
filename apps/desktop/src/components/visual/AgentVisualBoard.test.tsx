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
    expect(html).not.toContain('aria-label="等待审批的节点 执行进度"');
    expect(html).toContain("尚未收到待处理审批项");
    expect(html).toContain('aria-label="适应画布"');
    expect(html).toContain('aria-label="执行概览与下一步"');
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
    expect(html).toContain("1/2 个节点已完成");
    expect(html).not.toContain("已交付节点 执行进度");
    expect(html).not.toContain("等待依赖节点 执行进度");
    expect(html).toContain("已完成");
    expect(html).toContain("等待调度");
  });
});

describe("next actions use only the selected task and current round", () => {
  const current: TaskSummary = {
    id: "P", prompt: "验证", workspacePath: "/demo", status: "running", round: 2, createdAt: 0, updatedAt: 0
  };

  it("offers full plan approval before any DAG node exists, with no unrelated approval or synthetic percent", () => {
    const plan = { goalSummary: "确认此方案", nodes: [] };
    const html = renderToStaticMarkup(<AgentVisualBoard task={current} detail={emptyDetail(true)} experts={[]} onResolve={() => {}}
      pendingApprovals={[
        { approvalId: "a", taskId: current.id, actionType: "plan.review", summary: "审批真实计划", payload: { plan } },
        { approvalId: "b", taskId: "other", actionType: "tool.exec", summary: "隔离其他任务", payload: {} }
      ]} />);
    expect(html).toContain("查看并处理");
    expect(html).toContain("审批真实计划");
    expect(html).toContain("确认此方案");
    expect(html).toContain("仅允许本次");
    expect(html).toContain("只批准此处显示的操作，不更改沙箱设置，也不自动允许后续请求。");
    expect(html).toContain("拒绝");
    expect(html).not.toContain("隔离其他任务");
    expect(html).not.toContain('role="progressbar"');
    expect(html).not.toContain("15%");
  });

  it("discloses the exact file and workspace supplied by the daemon", () => {
    const html = renderToStaticMarkup(<AgentVisualBoard task={current} detail={emptyDetail(true)} experts={[]} onResolve={() => {}}
      pendingApprovals={[{ approvalId: "write", taskId: current.id, actionType: "fs.writeFile", summary: "验证文件",
        payload: { filePath: ".ocira/verify/replay-check.mts", rootPath: "/demo/.worktrees/P", unifiedDiff: "+check" } }]} />);
    expect(html).toContain("/demo/.worktrees/P");
    expect(html).toContain(".ocira/verify/replay-check.mts");
    expect(html).toContain("仅允许本次");
    expect(html).not.toContain("始终允许");
  });

  it("shows a route back to provide input, without a leftover running or completed node claim", () => {
    const detail = applyTaskEvent(emptyDetail(true), { type: "dag.node_update", nodeId: "r2_step_1",
      nodeTitle: "读取材料", status: "running" });
    const html = renderToStaticMarkup(<AgentVisualBoard task={{ ...current, status: "waiting_input" }}
      detail={detail} experts={[]} pendingApprovals={[]} onReplyToTask={() => {}} />);
    expect(html).toContain("等待你的回复");
    expect(html).toContain("前往任务对话");
    expect(html).toContain("0/1 个节点已完成");
    expect(html).toContain("未收到节点的终态事件");
    expect(html).not.toContain("正在执行");
  });

  it("describes a failed predecessor as a blocker for the dependent node", () => {
    let detail = applyTaskEvent(emptyDetail(true), { type: "dag.plan_created", plan: { goalSummary: "依次交付", nodes: [
      { id: "r2_first", title: "前置动作", expertId: "worker", dependsOn: [], instruction: "" },
      { id: "r2_next", title: "下一环节", expertId: "worker", dependsOn: ["r2_first"], instruction: "" }
    ] } });
    detail = applyTaskEvent(detail, { type: "dag.node_update", nodeId: "r2_first", status: "failed" });
    const html = renderToStaticMarkup(<AgentVisualBoard task={current} detail={detail} experts={[]} pendingApprovals={[]} />);
    expect(html).toContain("下一环节 · 前置未交付：前置动作");
    expect(html).toContain("查看阻塞");
    expect(html).toContain("0/2 个节点已完成");
  });
});
