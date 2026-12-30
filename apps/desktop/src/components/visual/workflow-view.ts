import type { TaskDetail, TaskSummary } from "../../lib/workspace-types";
import { activeWorkflow } from "../../lib/workflow-state";
import type { VisualNodeItem, VisualOverview } from "./agent-visual-model";
import { nodeActivity } from "./execution-attention";

export type StepAction = "pending" | "running" | "retry";
export type WorkflowStatus = "planning" | "queued" | "running" | "paused" | "attention" |
  "waiting_input" | "waiting_approval" | "completed" | "failed" | "cancelled" | "interrupted" | "history";

export const ordinal = (index: number) => String(index).padStart(2, "0");

export function elapsed(start?: number, end?: number) {
  if (start === undefined || end === undefined || !Number.isFinite(start + end)) return "—";
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  const hours = Math.floor(seconds / 3600);
  return [hours ? ordinal(hours) : "", ordinal(Math.floor(seconds / 60) % 60), ordinal(seconds % 60)].filter(Boolean).join(":");
}

export function stepSummary(item: VisualNodeItem, nodeMap: VisualOverview["nodeMap"]) {
  const { node } = item;
  if (node.revision?.state === "queued" && item.status === "running") return "修改已排队，等待下一次操作";
  if (node.skippedByUser) return "已按你的设置跳过，未执行";
  if (node.skipped) return "前置步骤未完成，已跳过";
  if (item.status === "running" && node.attempt && !item.latestPhase) return "正在重试 · 第 " + node.attempt + " 次尝试";
  if (item.status === "completed" && !item.latestPhase && item.isVerificationStep) return "已完成验证";
  const activity = nodeActivity(item, nodeMap);
  if (node.planSource === "agent" && node.instruction && (activity === "正在执行" ||
      item.status === "pending" && !activity.startsWith("前置未交付"))) {
    return node.instruction.trim().split(/[。；\n]/u, 1)[0].slice(0, 100) || activity;
  }
  return activity;
}

export function primaryStep(nodes: VisualNodeItem[]) {
  return nodes.find(item => item.status === "waiting_approval")
    ?? nodes.find(item => item.status === "failed" && !item.node.recoveredBy && !item.node.skipped && !item.node.autoSkipped)
    ?? nodes.find(item => item.status === "running")
    ?? nodes.find(item => item.status === "pending")
    ?? nodes.find(item => item.node.autoSkipped && !item.node.recoveredBy)
    ?? nodes.at(-1);
}

export function workflowView(task: TaskSummary, overview: VisualOverview, detail: TaskDetail | undefined,
  round: number, current: number, approval = false) {
  const nodes = overview.nodes.filter(item => item.round === round);
  const positions = new Map(nodes.map((item, index) => [item.nodeId, index + 1]));
  const historical = round !== current;
  const active = historical ? undefined : activeWorkflow(task, detail, current);
  const control = active?.control;
  const failed = nodes.find(item => item.status === "failed" && !item.node.skipped && !item.node.recoveredBy);
  const running = nodes.filter(item => item.status === "running");
  const recovered = (item: VisualNodeItem) => Boolean(item.node.recoveredBy &&
    overview.nodeMap[item.node.recoveredBy]?.status === "completed");
  const completed = nodes.filter(item => item.status === "completed" || recovered(item)).length;
  const planner = detail?.nodes[(round > 1 ? "r" + round + "_" : "") + "planner"];
  const status: WorkflowStatus = historical ? "history" : approval ? "waiting_approval" :
    detail?.finished ?? (task.status !== "running" ? task.status : control?.paused ? "paused" :
      control?.retryable.length ? "attention" : nodes.some(n => n.status === "waiting_approval") ? "waiting_approval" :
      !nodes.length && planner?.status === "running" ? "planning" : "running");
  const source = nodes.find(n => n.node.planSource)?.node.planSource;
  const sourceLabel = source === "agent" ? "Agent 自动生成" : source === "direct" ? "Agent 直接执行"
    : source === "fallback" ? "单步执行 · 规划回退" : "执行步骤";
  function skipFor(item: VisualNodeItem): "skip" | "unskip" | undefined {
    if (!control?.scheduledSkips || item.round !== current || item.status !== "pending" ||
        item.node.revision?.state === "queued" || !item.node.instruction?.trim() || item.node.skipped) return;
    return control.scheduledSkips.includes(item.nodeId) ? "unskip" : "skip";
  }
  function actionFor(item: VisualNodeItem): StepAction | undefined {
    if (!active || item.round !== current || item.node.revision?.state === "queued" ||
        item.node.recoveredBy || item.node.skipped || skipFor(item) === "unskip") return;
    if (item.status === "failed" && control?.retryable.includes(item.nodeId)) return "retry";
    if (!item.node.instruction?.trim()) return;
    if (item.status === "pending" || item.status === "running") return item.status;
  }
  const first = nodes.flatMap(item => item.node.dispatchedAt ?? item.node.startedAt ?? []);
  const last = nodes.flatMap(item => item.node.completedAt ?? item.node.updatedAt ?? []);
  const started = first.length ? Math.min(...first) : planner?.startedAt;
  const live = !historical && task.status === "running" && !detail?.finished;
  const end = live ? undefined : last.length ? Math.max(...last) : task.updatedAt;
  const held = control?.retryable.map(id => overview.nodeMap[id]).find(Boolean);
  const focus = held ?? primaryStep(nodes);
  return { round, nodes, positions, focus, active, control, status, failed, running, completed,
    source, sourceLabel, actionFor, skipFor, started, end, live, historical, planner, recovered };
}
export type WorkflowView = ReturnType<typeof workflowView>;

/** A pending step's instruction says what to do. Its start condition explains
 * which upstream results the scheduler still needs. */
export function startCondition(item: VisualNodeItem, view: WorkflowView, nodeMap: VisualOverview["nodeMap"]) {
  if (view.historical || !view.live) return "本轮停止执行时，这一步尚未开始。";
  if (view.skipFor(item) === "unskip") {
    return "轮到这一步时会直接跳过。在此之前可以取消跳过。" +
      (item.dependents.length ? "依赖它的步骤也会因缺少结果而跳过。" : "");
  }
  const waiting = item.dependsOn.map(id => nodeMap[id]).filter(parent =>
    parent && parent.status !== "completed" && !view.recovered(parent) && parent.nodeId !== item.node.repairOf);
  const failed = waiting.filter(parent => parent.status === "failed");
  const titles = (steps: VisualNodeItem[]) => steps.map(parent => "「" + parent.title + "」").join("、");
  const paused = view.control?.paused;
  if (failed.length && view.control?.scheduledSkips) return titles(failed) + "未完成。缺少必要结果时会自动跳过这一步。";
  if (failed.length) return titles(failed) + "未完成。请先处理前置步骤。" + (paused ? "工作流目前已暂停。" : "");
  if (waiting.length) return "等待" + titles(waiting) + "完成" + (paused ? "，并在恢复执行后开始。" : "后自动开始。");
  if (paused) return "工作流已暂停。恢复执行后，这一步将等待调度。";
  if (view.status === "waiting_approval") return "工作流有待处理的审批，请先查看审批内容。";
  return item.dependsOn.length ? "所需的前置结果已就绪，正在等待调度。" : "无需等待其他步骤，正在等待调度。";
}

/** The compact view is a window on the actual graph. Never join unrelated
 * siblings merely because they are next to each other on screen. */
export function nearbySteps(view: WorkflowView) {
  const { nodes, focus } = view;
  if (!focus) return [];
  const cluster = nodes.filter(n => n.stage === focus.stage);
  const index = Math.max(0, Math.min(cluster.indexOf(focus), cluster.length - 2));
  const visible = cluster.slice(index, index + 2);
  const parents = nodes.filter(n => visible.some(step => step.dependsOn.includes(n.nodeId)));
  if (visible.length === 1 && parents.length > 1) return [parents.slice(0, 2), visible];
  if (parents.length) return [parents.slice(0, 2), visible];
  const children = nodes.filter(n => visible.some(step => n.dependsOn.includes(step.nodeId)));
  return children.length ? [visible, children.slice(0, 2)] : [visible];
}
