import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { applyTaskEvent, emptyDetail, type TaskSummary } from "../../lib/workspace-types";
import { FloatingExecutionPanel } from "./FloatingExecutionPanel";
import { AgentClaimMap } from "./AgentClaimMap";

const task: TaskSummary = { id: "demo", prompt: "界面回归", workspacePath: "/demo", status: "running", createdAt: 0, updatedAt: 0 };

describe("floating execution view", () => {
  it("renders both views inside one named non-modal panel and keeps a mounted collapsed state", () => {
    const render = (open: boolean) => renderToStaticMarkup(<FloatingExecutionPanel
      open={open} task={task} detail={undefined} experts={[]} pendingApprovals={[]} onClose={() => {}} />);
    const open = render(true);
    expect(open).toContain("data-execution-overlay");
    expect(open).not.toContain("aria-modal");
    expect(open).toContain("协作流程图");
    expect(open).toContain("Agent 认领图");
    expect(open).toContain("正在同步执行事件");
    expect(open).not.toContain(">卡片<");
    expect(render(false)).toMatch(/<section[^>]+class="[^"]+ hidden"/);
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
