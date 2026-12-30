import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { applyTaskEvent, emptyDetail, type TaskSummary } from "../../lib/workspace-types";
import { activeWorkflow } from "../../lib/workflow-state";
import { buildTaskVisualOverview } from "./agent-visual-model";
import { workflowCommand } from "./workflow-commands";
import { workflowLayout, NODE_HEIGHT, NODE_WIDTH } from "./workflow-layout";
import { workflowLog } from "./workflow-log";
import { nearbySteps, startCondition, stepSummary, workflowView } from "./workflow-view";
import { WorkflowMini } from "./WorkflowMini";
import { WorkflowOperations } from "./WorkflowOperations";
import { executionChoice, executionTask, resolveExecution } from "./execution-activity";

const task: TaskSummary = {
  id: "task_1", prompt: "检查应用并写报告", status: "running",
  workspacePath: "/work", round: 1, createdAt: 1000, updatedAt: 2000
};
const attemptId = "c9591e3a-2314-40ef-bbd8-99290f7ee07e";
const plan = {
  goalSummary: task.prompt,
  nodes: [[], ["root"], ["root"], ["ui", "api"], ["test", "root"]].map((dependsOn, i) => ({
    id: ["root", "ui", "api", "test", "ship"][i], dependsOn, isVerificationStep: i === 3,
    title: ["核对需求", "确定界面结构", "确认接口", "集成测试", "交付报告"][i],
    expertId: "expert" + i, instruction: "内部指令" + i
  }))
};
const initial = { version: 0, paused: false, retryable: [] };
function setup(project = false) {
  const events: Record<string, unknown>[] = [];
  let detail = emptyDetail(true);
  const emit = (type: string, extra: Record<string, unknown> = {}) => {
    const seq = events.length + 1;
    const event = { seq, timestamp: seq * 1000, type, attemptId, taskId: task.id, round: 1, ...extra };
    events.push(event);
    detail = applyTaskEvent(detail, event);
  };
  const update = (nodeId: string, status: string, other: Record<string, unknown> = {}) =>
    emit("dag.node_update", { nodeId, status, ...other });
  const state = (version: number, retryable: string[], retry?: Record<string, unknown>, paused = false) =>
    emit("dag.workflow_state", { control: { version, retryable, paused }, retry });
  function read(round = 1, current = 1) {
    const overview = buildTaskVisualOverview(detail, [], task.status);
    const view = workflowView(task, overview, detail, round, current);
    return { view, detail, overview, nodes: overview.nodeMap, log: workflowLog(view, detail) };
  }
  emit("task.started");
  emit("dag.plan_created", { source: "agent", plan });
  emit("dag.workflow_ready", { control: project ? { ...initial, scheduledSkips: [] } : initial });
  update("root", "completed");
  return { emit, read, update, state, events };
}

describe("desktop workflow projection", () => {
  it("offers skip only before dispatch and replays marks, undo and actual omission independently", () => {
    const { emit, update, read, events } = setup(true);
    update("ui", "running");
    const render = () => renderToStaticMarkup(createElement(WorkflowMini, {
      task, detail: read().detail, experts: [], pendingApprovals: [], titleId: "flow", onInspect() {}, onClose() {}
    }));
    const mark = (version: number, scheduledSkips: string[]) =>
      emit("dag.workflow_state", { control: { ...initial, version, scheduledSkips } });
    const first = read();
    expect(first.view.skipFor(first.nodes.root)).toBeUndefined();
    expect(first.view.skipFor(first.nodes.ui)).toBeUndefined();
    expect(read(1, 2).view.skipFor(first.nodes.api)).toBeUndefined();
    expect(render()).toContain("跳过 · 确认接口");
    expect(render()).not.toContain("跳过 · 确定界面结构");
    expect(workflowCommand(task.id, first.view, { item: first.nodes.api, action: "skip" })).toEqual({
      method: "task.workflow.control",
      params: { taskId: task.id, attemptId, round: 1, action: "skip", expectedVersion: 0, expectedRevision: 0, nodeId: "api" }
    });
    mark(1, ["api"]);
    const scheduled = read();
    expect(scheduled.nodes.api.status).toBe("pending");
    expect(scheduled.view.actionFor(scheduled.nodes.api)).toBeUndefined();
    expect(startCondition(scheduled.nodes.api, scheduled.view, scheduled.nodes)).toContain("轮到这一步");
    expect(render()).toContain("取消跳过 · 确认接口");
    expect(render()).toContain("将跳过");
    expect(workflowCommand(task.id, scheduled.view, { item: scheduled.nodes.api, action: "unskip" }).params)
      .toMatchObject({ action: "unskip", expectedVersion: 1 });
    mark(2, []);
    expect(read().view.actionFor(read().nodes.api)).toBe("pending");
    mark(3, ["api"]);
    mark(2, []);
    update("api", "failed", { skipped: true, skippedByUser: true });
    const result = read();
    expect(result.view.skipFor(result.nodes.api)).toBeUndefined();
    expect(stepSummary(result.nodes.api, result.nodes)).toContain("按你的设置跳过");
    expect(result.log.filter(e => e.who === "你").map(e => e.verb + e.label))
      .toEqual(["预设跳过「确认接口」", "取消跳过「确认接口」", "预设跳过「确认接口」"]);
    expect(events.reduce(applyTaskEvent, emptyDetail(true))).toEqual(result.detail);
  });

  it("retains project failures without asking for intervention or taking focus from running steps", () => {
    const { update, read } = setup(true);
    update("ui", "failed", { autoSkipped: true, failure: { summary: "请求超时" } });
    update("api", "running");
    const { view, nodes, log } = read();
    expect(view.focus?.nodeId).toBe("api");
    expect(view.status).toBe("running");
    expect(view.skipFor(nodes.ui)).toBeUndefined();
    expect(view.actionFor(nodes.ui)).toBeUndefined();
    expect(log).toContainEqual(expect.objectContaining({ verb: "失败", label: "已自动跳过 · 请求超时" }));
    expect(startCondition(nodes.test, view, nodes)).not.toContain("请先处理");
    expect(() => workflowCommand(task.id, view, { item: nodes.ui, action: "skip" })).toThrow();
  });

  it("explains only the unfinished prerequisites and respects pauses and history", () => {
    const { read, update, state } = setup();
    const reason = (current = 1) => {
      const { view, nodes } = read(1, current);
      return startCondition(nodes.test, view, nodes);
    };
    expect(reason()).toBe("等待「确定界面结构」、「确认接口」完成后自动开始。");
    update("ui", "completed");
    update("api", "failed");
    state(1, ["api"]);
    expect(reason()).toBe("「确认接口」未完成。请先处理前置步骤。");
    update("api", "completed");
    state(2, [], undefined, true);
    expect(reason()).toContain("恢复执行");
    state(3, []);
    expect(reason()).toContain("已就绪");
    expect(reason(2)).toContain("尚未开始");
  });

  it("keeps an active generated mini through delivery with recovery and result actions", () => {
    const { emit, read, update, state } = setup();
    const render = (summary: TaskSummary) => renderToStaticMarkup(createElement(WorkflowMini, {
      task: summary, detail: read().detail, experts: [], pendingApprovals: [], titleId: "flow",
      onInspect() {}, onClose() {}
    }));
    const visible = executionTask(task, read().detail);
    expect(visible.generatedWorkflow).toBe(true);
    const choice = executionChoice(task.id, visible, visible, "activity");
    update("ui", "completed");
    update("api", "failed");
    state(1, ["api"]);
    expect(render(task)).toContain("修改并重试");
    expect(render(task)).toContain("1 个后续步骤等待中");
    state(2, [], { nodeId: "api", attempt: 2 });
    for (const id of ["api", "test", "ship"]) update(id, "completed");
    emit("task.finished", { status: "completed" });
    const finished = { ...task, status: "completed" as const };
    expect(render(finished)).toContain("查看预览");
    expect(render(finished)).not.toContain("修改并重试");
    expect(read().detail.editableWorkflow).toBeUndefined();
    expect(read().detail.workflowRound).toBe(1);
    expect(resolveExecution(task.id, [finished], choice).mode).toBe("activity");
    expect(resolveExecution(task.id, [finished], null).mode).toBe("closed");
    expect(resolveExecution(task.id, [finished], executionChoice(task.id, visible, visible, "closed")).mode).toBe("closed");
    emit("task.started", { attemptId: "next" });
    expect(read().detail.workflowRound).toBeUndefined();
  });

  it("shows live planning without inventing steps or completions", () => {
    const detail = applyTaskEvent(emptyDetail(true), {
      type: "dag.node_update", nodeId: "planner", title: "规划任务", status: "running"
    });
    const html = renderToStaticMarkup(createElement(WorkflowMini, {
      task, detail, experts: [], pendingApprovals: [], titleId: "flow", onInspect() {}, onClose() {}
    }));
    expect(html).toContain("Agent 正在编写工作流");
    expect(html).not.toContain("查看步骤 · ");
    expect(html).not.toContain("查看预览");
  });

  it("keeps concurrent steps separate and applies a queued edit only on the agent's receipt", () => {
    const { emit, read, update } = setup();
    update("ui", "running");
    update("api", "running");
    const before = read();
    expect(before.view.sourceLabel).toBe("Agent 自动生成");
    expect(nearbySteps(before.view).map(column => column.map(n => n.nodeId))).toEqual([["root"], ["ui", "api"]]);
    expect(workflowCommand(task.id, before.view, { item: before.nodes.ui, instruction: "仅阅读" })).toEqual({
      method: "task.workflow.revise",
      params: { attemptId, round: 1, taskId: task.id, expectedRevision: 0, nodeId: "ui", instruction: "仅阅读" }
    });
    const change = { revision: 1, state: "queued", instruction: "仅阅读" };
    emit("dag.node_revised", { nodeId: "ui", change });
    const pending = read();
    expect(pending.view.actionFor(pending.nodes.ui)).toBeUndefined();
    expect(pending.nodes.ui.node.instruction).toBe("内部指令1");
    expect(pending.view.actionFor(pending.nodes.api)).toBe("running");
    expect(pending.view.actionFor(pending.nodes.test)).toBe("pending");
    emit("dag.node_revised", { nodeId: "ui", change: { ...change, state: "applied" } });
    emit("dag.node_revised", { nodeId: "ui", change });
    expect(read().nodes.ui.node.instruction).toBe("仅阅读");
    expect(read().nodes.api.node).toEqual(before.nodes.api.node);
    expect(read().detail.workflowLog?.map(e => e.action)).toEqual(["queued", "applied"]);
  });

  it("ignores stale states, stale attempts and attempts to act on a historical round", () => {
    const { emit, read, state } = setup();
    state(1, [], undefined, true);
    state(0, []);
    emit("dag.node_revised", { nodeId: "api", attemptId: "old",
      change: { revision: 3, state: "applied", instruction: "不要覆盖" } });
    emit("dag.node_update", { nodeId: "api", attemptId: "old", status: "completed" });
    emit("dag.workflow_state", { round: 2, control: { ...initial, version: 7 } });
    const { view, nodes, detail } = read();
    expect(view.status).toBe("paused");
    expect(nodes.api.node.instruction).toBe("内部指令2");
    expect(nodes.api.status).toBe("pending");
    expect(workflowCommand(task.id, view, "resume").params).toMatchObject({ expectedVersion: 1 });
    expect(activeWorkflow(task, { ...detail, syncError: "同步失败" })).toBeUndefined();
    expect(activeWorkflow(task, { ...detail, activeAttemptId: "changed" })).toBeUndefined();
    expect(read(1, 2).view.actionFor(nodes.api)).toBeUndefined();
    expect(() => workflowCommand(task.id, read(1, 2).view, "pause")).toThrow();
    emit("task.finished", { status: "cancelled" });
    expect(read().view.active).toBeUndefined();
  });

  it("condenses successful steps with tool results while keeping errors and searchable bookends", () => {
    const { update, read } = setup();
    update("ui", "running", { phase: "读取文件 panel.tsx", toolCallId: "read" });
    update("ui", "running", { toolCallId: "read", toolStatus: "completed" });
    update("ui", "completed");
    update("api", "running", { phase: "运行命令 pnpm test", toolCallId: "cmd" });
    update("api", "running", { toolCallId: "cmd", toolStatus: "completed" });
    update("api", "failed", { failure: { summary: "缺少测试报告" } });
    const entries = read().log;
    const render = (searching: boolean) => renderToStaticMarkup(createElement(WorkflowOperations, {
      entries, live: true, compact: true, drawer: true, searching, onSelect() {}
    }));
    const compact = render(false);
    expect(compact).toContain("panel.tsx");
    expect(compact).toContain("pnpm test");
    expect(compact).toContain("缺少测试报告");
    expect(compact).toContain("核对需求");
    expect(compact).not.toContain("确定界面结构");
    const searchable = render(true);
    expect(searchable).toContain("开始 确定界面结构");
    expect(searchable).toContain("完成 确定界面结构");
  });

  it("keeps the audit trail on a retry, hides raw model messages and accepts only explicit tool results", () => {
    const { emit, read, state, update, events } = setup();
    update("api", "running", { phase: "读取文件 api.ts", toolCallId: "a", thinkingChunk: "不应显示的推理" });
    update("api", "running", { toolCallId: "a", toolStatus: "completed" });
    update("api", "running", { phase: "读取文件 pending.ts", toolCallId: "b" });
    update("api", "failed", { outputChunk: "模型正文", chunkKind: "text", failure: { summary: "缺少文件" } });
    state(1, ["api"]);
    const failed = read();
    expect(failed.view.focus?.nodeId).toBe("api");
    expect(failed.view.status).toBe("attention");
    expect(failed.log.filter(t => t.verb === "读取").map(t => [t.label, t.state])).toEqual([
      ["api.ts", "completed"], ["pending.ts", "pending"]
    ]);
    expect(JSON.stringify(failed.log)).not.toMatch(/模型正文|不应显示的推理|内部指令/u);
    const instruction = "核实项目中真实接口";
    expect(workflowCommand(task.id, failed.view, { item: failed.nodes.api, instruction })).toEqual({
      method: "task.workflow.control", params: {
        action: "retry", taskId: task.id, nodeId: "api", round: 1, attemptId, expectedRevision: 0, expectedVersion: 1, instruction
      }
    });
    state(2, [], { nodeId: "api", attempt: 2, change: { revision: 1, instruction, state: "applied" } });
    const retry = read();
    expect(retry.nodes.api.node).toMatchObject({ instruction, status: "pending", attempt: 2, steps: [], output: "", resultText: "", thinking: "" });
    expect(retry.nodes.api.node.previousRuns).toHaveLength(1);
    expect(retry.nodes.api.node.previousRuns?.[0].steps).toHaveLength(2);
    expect(retry.log.filter(e => e.verb === "失败")).toHaveLength(1);
    expect(retry.nodes.root.node).toEqual(failed.nodes.root.node);
    update("api", "running");
    update("api", "completed");
    emit("dag.workflow_state", { control: { ...initial, version: 3, closed: true } });
    const final = read();
    expect(final.view.active).toBeUndefined();
    expect(events.reduce(applyTaskEvent, emptyDetail(true))).toEqual(final.detail);
    expect(applyTaskEvent(final.detail, events.at(-1)!)).toBe(final.detail);
  });

  it("renders a failed automatic repair as an actionable step and reconnects downstream to its retest", () => {
    const { read, state, update } = setup();
    update("ui", "completed");
    update("api", "completed");
    update("test", "failed");
    update("fix_test", "pending", { recovery: { kind: "repair", forNode: "test", dependsOn: ["api", "ui"], instruction: "核实后修复" } });
    update("reverify_test", "pending", { recovery: { kind: "retest", forNode: "test", dependsOn: ["api", "ui", "fix_test"], instruction: "重新验证" } });
    update("fix_test", "failed");
    state(1, ["fix_test"]);
    const { view, nodes } = read();
    expect(nodes.fix_test.node.instruction).toBe("核实后修复");
    expect(view.actionFor(nodes.test)).toBeUndefined();
    expect(view.actionFor(nodes.fix_test)).toBe("retry");
    expect(nodes.ship.dependsOn).toContain("reverify_test");
    expect(nodes.ship.stage).toBeGreaterThan(nodes.reverify_test.stage);
    state(2, [], { nodeId: "fix_test", attempt: 2 });
    update("fix_test", "completed");
    update("reverify_test", "completed");
    expect(read().view.recovered(nodes.test)).toBe(true);
    expect(read().view.completed).toBe(6);
  });

  it("uses stable ports and leaves space above parallel groups for a long dependency", () => {
    const { read, update } = setup();
    const positions = () => {
      const { overview } = read();
      return workflowLayout(overview.stages, overview.edges);
    };
    const layout = positions();
    expect(layout.groups).toHaveLength(1);
    expect(layout.paths).toHaveLength(6);
    const all = [...layout.slots.values()];
    for (const a of all) for (const b of all) {
      if (a !== b) expect(Math.abs(a.x - b.x) >= NODE_WIDTH || Math.abs(a.y - b.y) >= NODE_HEIGHT).toBe(true);
    }
    expect(layout.paths.find(path => path.edge.from === "root" && path.edge.to === "ship")!.arrow!.y)
      .toBeLessThan(layout.groups[0].top);
    update("api", "running", { phase: "读取文件 " + "很长的文件名".repeat(16) });
    expect(positions().paths.map(path => path.d)).toEqual(layout.paths.map(path => path.d));
  });
});
