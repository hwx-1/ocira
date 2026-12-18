import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { applyTaskEvent, emptyDetail, type TaskDetail, type TaskSummary } from "../../lib/workspace-types";
import { AgentClaimMap } from "./AgentClaimMap";
import { AgentVisualBoard } from "./AgentVisualBoard";
import { buildTaskVisualOverview } from "./agent-visual-model";
import { buildClaimForest } from "./claim-forest";

const task: TaskSummary = { id: "P", prompt: "验证", workspacePath: "/demo", status: "running", createdAt: 0, updatedAt: 0 };
const publish = { type: "ephemeral.task_published", boardTaskId: "b1", title: "回归验证", publisherAgentId: "lead", assigneeAgentId: "worker" };
const claim = { type: "ephemeral.task_claimed", boardTaskId: "b1", agentId: "worker", agentName: "测试 Agent" };
const progress = { type: "ephemeral.progress", boardTaskId: "b1", phase: "检查", summary: "验证布局", percent: 40 };
function replay(...events: Record<string, unknown>[]) {
  return events.reduce<TaskDetail>((d, e, i) => applyTaskEvent(d, { seq: i + 1, ...e }), emptyDetail(true));
}
const html = (detail: TaskDetail) => renderToStaticMarkup(<AgentClaimMap detail={detail} swarm={detail.swarm} task={task} />);

describe("Agent claim map", () => {
  it("distinguishes an assignment, a real claim and a live branch", () => {
    expect(html(replay(publish))).toContain("待 worker 认领");
    const claimed = html(replay(publish, claim));
    expect(claimed).toContain("已认领 · 等待执行");
    expect(claimed).toContain("测试 Agent");
    expect(claimed).not.toContain("data-claim-flow");
    const started = html(replay(publish, claim, { ...claim, type: "ephemeral.task_started" }));
    expect(started).toContain('data-claim-state="running"');
    expect(started).toContain("data-claim-flow");
    expect(started).not.toContain("%");
  });

  it("renders simultaneous leads, deduplicates replay and shows only actual worker output", () => {
    const detail = replay(
      { type: "ephemeral.agent_created", agentId: "lead", name: "验证主控", role: "lead", parentAgentId: "root" },
      publish, claim, progress, { ...progress, seq: 4 }, { ...claim, agentId: "other", agentName: "后来者" },
      { ...publish, boardTaskId: "b2", title: "测试报告" },
      { ...claim, boardTaskId: "b2", agentId: "worker2", agentName: "报告 Agent" },
      { ...progress, boardTaskId: "b2", summary: "整理中", percent: undefined },
      { ...publish, boardTaskId: "b3", publisherAgentId: "lead2" }
    );
    const output = html(detail);
    expect(output.match(/data-claim-flow/g)).toHaveLength(2);
    expect(output).toContain("2 路并行");
    expect(output).toContain("40%");
    expect(output).not.toContain("后来者");
    expect(detail.swarm!.tasks[0].progress).toHaveLength(1);
    const forest = buildClaimForest({ swarm: detail.swarm });
    expect(forest.groups.map(g => g.publisher)).toEqual(["验证主控", "lead2"]);
    expect(forest.groups[0].parent).toBe("主控");
    expect(forest.groups[0].branches[0].history?.map(event => event.kind))
      .toEqual(["task_published", "task_claimed", "task_progress"]);
    const matched = buildClaimForest({ swarm: detail.swarm, query: "验证主控 布局" });
    expect(matched.groups[0].branches.map(b => b.key)).toEqual(["board:b1"]);
    expect(buildClaimForest({ swarm: detail.swarm, filter: "failed" }).groups).toHaveLength(0);
  });

  it.each(["completed", "failed", "cancelled"])("does not revive a %s handoff for a late claim or progress", status => {
    const detail = replay(publish, claim, progress, {
      ...claim, type: "ephemeral.task_finished", status, outputSummary: "回归通过", error: "校验未通过"
    }, claim, progress);
    const output = html(detail);
    expect(output).toContain(`data-claim-state="${status}"`);
    expect(output).not.toContain("data-claim-flow");
    expect(output).toContain(status === "completed" ? "回归通过" : "校验未通过");
    expect(detail.swarm!.tasks[0].progress).toHaveLength(1);
  });

  it("never animates an old round, a destroyed actor or an interrupted task", () => {
    const detail = replay(publish, claim, progress);
    for (const event of [
      { type: "task.follow_up", prompt: "再来", round: 2 },
      { type: "ephemeral.agent_created", agentId: "worker", name: "测试 Agent", role: "worker" },
      { type: "ephemeral.swarm_destroyed", count: 1 },
      { type: "task.finished", status: "failed" }
    ]) {
      let closed = applyTaskEvent(detail, event);
      if (event.type === "ephemeral.agent_created") {
        closed = applyTaskEvent(closed, { type: "ephemeral.agent_destroyed", agentId: "worker" });
      }
      expect(html(closed)).toContain('data-claim-state="unconfirmed"');
      expect(html(closed)).not.toContain("data-claim-flow");
    }
    const filtered = buildClaimForest({ swarm: detail.swarm, task: { ...task, round: 2 }, round: 2 });
    expect(filtered.groups).toHaveLength(0);
    expect(filtered.rounds).toEqual([1]);
  });

  it("does not hide an unassigned agent or falsely report a failed prerequisite as running", () => {
    const detail = replay(
      { type: "ephemeral.agent_created", agentId: "a", name: "待命成员", parentAgentId: "root" },
      publish, claim, { ...claim, type: "ephemeral.task_finished", status: "failed" },
      { ...publish, boardTaskId: "next", title: "交付报告", dependsOn: ["b1"] }
    );
    expect(html(detail)).toContain('data-claim-state="idle"');
    expect(html(detail)).toContain("前置未交付：回归验证");
    expect(html(detail)).not.toContain("data-claim-flow");
  });

  it("keeps DAG selection and phase text without inventing a claim or progress percentage", () => {
    const detail = replay({ type: "dag.plan_created", plan: { goalSummary: "验证", nodes: [
      { id: "step_1", title: "测试", expertId: "tester", dependsOn: [], instruction: "" }
    ] } }, { type: "dag.node_update", nodeId: "step_1", status: "running", phase: "检查输出" });
    const output = renderToStaticMarkup(<AgentClaimMap task={task} detail={detail}
      overview={buildTaskVisualOverview(detail, [], task.status)} onSelectNode={() => {}} />);
    expect(output).toContain('data-execution-node="step_1"');
    expect(output).toContain("检查输出");
    expect(output).not.toContain("已认领");
    expect(output).not.toContain("%");
  });

  it("labels DAG work as numbered steps rather than manufacturing agents from the repeated role", () => {
    const detail = replay({ type: "dag.plan_created", plan: { goalSummary: "分析", nodes: ["检查导航", "检查配色"].map((title, i) =>
      ({ id: "step_" + i, title, expertId: "general-assistant", dependsOn: [], instruction: "" })) } });
    const output = renderToStaticMarkup(<AgentClaimMap task={task} detail={detail}
      overview={buildTaskVisualOverview(detail, [], task.status)} />);
    expect(output).toContain('<b title="检查导航">检查导航</b>');
    expect(output).toContain("计划步骤 1 · 通用助手");
    expect(output).toContain("计划步骤 2 · 通用助手");
    expect(output).not.toContain("general-assistant");
  });
  it("distinguishes historical equal names while keeping repeat assignments and reclaimed identities stable", () => {
    const events = [["a", "identity"], ["b", undefined], ["a2", "identity"]].map(([id, collaboratorId]) =>
      ({ type: "ephemeral.agent_created", agentId: id, collaboratorId, name: "设计", parentAgentId: "lead" }));
    const detail = replay(...events, ...["a", "b", "a", "a2"].flatMap((id, i) => [
      { ...publish, boardTaskId: "b" + i, assigneeAgentId: id }, { ...claim, boardTaskId: "b" + i, agentId: id, agentName: "设计" }
    ]));
    expect(buildClaimForest({ swarm: detail.swarm }).groups[0].branches.map(b => b.agent))
      .toEqual(["设计", "设计 · 2", "设计", "设计"]);
  });

  it("opens the map in a floating board for current delegated work but not old rounds", () => {
    const render = (detail: TaskDetail) => renderToStaticMarkup(<AgentVisualBoard floating task={task}
      detail={detail} experts={[]} pendingApprovals={[]} />);
    expect(render(replay(publish, claim))).toContain('aria-label="Agent 认领图" aria-pressed="true"');
    expect(render(replay(publish, claim, { type: "task.follow_up", prompt: "继续", round: 2 })))
      .toContain('aria-label="Agent 认领图" aria-pressed="false"');
  });
});
