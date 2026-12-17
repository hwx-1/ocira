import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { BotInfo, BotRun } from "@myagent/protocol-sdk";
import { BotInspector } from "./BotInspector";

const bot: BotInfo = {
  id: "bot", name: "助手", avatar: "cat", persona: "", expertId: null, preferredModelId: null,
  directory: "/bot", projectPath: null, enabled: true, approvalMode: "manual",
  createdBy: "user", createdAt: 1, updatedAt: 1
};

function run(status: BotRun["status"]): BotRun {
  return {
    id: "run", automationId: "auto", botId: bot.id, triggerType: "manual", status,
    taskId: "task-42", prompt: "整理本周报告", scheduledKey: null, deliveryId: null,
    eventName: null, workerId: null, projectPath: null, result: null, error: null,
    createdAt: 1, startedAt: null, finishedAt: null, updatedAt: 1
  };
}

describe("BotInspector 当前事项", () => {
  it("待验收交付独立可见，当前事项和最近历史不重复", () => {
    const task: BotRun = { ...run("completed"), review: { attemptId: "id", state: "pending" } };
    const markup = renderToStaticMarkup(
      <BotInspector bot={bot} automations={[]} runs={[task]} onManage={vi.fn()} onOpenTask={vi.fn()} />
    );
    expect(markup).toContain("可验收");
    expect(markup.split(task.prompt)).toHaveLength(2);
    expect(markup).not.toContain("还没有事项");
  });

  it("仅有一项待回答任务时仍显示可打开的任务卡片", () => {
    const task = run("waiting_input");
    const onOpenTask = vi.fn();
    // 服务端渲染不保留事件处理器，从渲染树中取出任务按钮，验证它实际打开的任务。
    type Button = { children?: React.ReactNode; disabled?: boolean; onClick?: () => void };
    const buttons: React.ReactElement<Button>[] = [];
    function collect(node: React.ReactNode) {
      React.Children.forEach(node, (child) => {
        if (!React.isValidElement<Button>(child)) return;
        if (child.type === "button") buttons.push(child);
        else collect(child.props.children);
      });
    }
    function Inspector() {
      const view = BotInspector({ bot, automations: [], runs: [task], onManage: vi.fn(), onOpenTask });
      collect(view);
      return view;
    }
    const markup = renderToStaticMarkup(<Inspector />);
    expect(markup).not.toContain("还没有事项");
    const card = buttons.find((button) => renderToStaticMarkup(button).includes(task.prompt));
    expect(card).toBeDefined();
    expect(renderToStaticMarkup(card)).toMatch(/待回答|等待回答|等待回复/);
    expect(card?.props.disabled).not.toBe(true);
    card?.props.onClick?.();
    expect(onOpenTask).toHaveBeenCalledWith(task.taskId);
  });

  it.each([
    ["queued", "排队中"],
    ["waiting_approval", "待审批"],
    ["running", "执行中"]
  ] as const)("显示 %s 对应的状态", (status, label) => {
    const task = run(status);
    const markup = renderToStaticMarkup(
      <BotInspector bot={bot} automations={[]} runs={[task]} onManage={vi.fn()} onOpenTask={vi.fn()} />
    );
    expect(markup).toContain(task.prompt);
    expect(markup).toContain(label);
    if (status !== "running") expect(markup).not.toContain("执行中");
  });
});
