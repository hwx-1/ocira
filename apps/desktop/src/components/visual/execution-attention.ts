import type { ApprovalItem, EphemeralBoardTaskView, TaskSummary } from "../../lib/workspace-types";
import type { VisualNodeItem, VisualOverview } from "./agent-visual-model";

const CLOSED = new Set<TaskSummary["status"]>(["completed", "failed", "cancelled", "interrupted"]);

export function pendingTaskApprovals(taskId: string, approvals: ApprovalItem[]): ApprovalItem[] {
  return approvals.filter(approval => approval.taskId === taskId);
}

/** These are observed dependencies, not projected progress or dispatch order. */
export function dependencyState(
  ids: readonly string[],
  read: (id: string) => { title: string; status: string } | undefined
) {
  const blocker = ids.find(id => ["failed", "cancelled"].includes(read(id)?.status ?? ""));
  if (blocker) return { kind: "blocked" as const, id: blocker, title: read(blocker)?.title ?? blocker };
  const waiting = ids.find(id => read(id)?.status !== "completed");
  if (waiting) return { kind: "waiting" as const, id: waiting, title: read(waiting)?.title ?? waiting };
  return { kind: "ready" as const };
}

export function nodeActivity(item: VisualNodeItem, nodes: VisualOverview["nodeMap"]) {
  if (item.status === "unconfirmed") return "未收到节点的终态事件";
  const retry = item.node.recoveredBy && nodes[item.node.recoveredBy];
  if (retry && retry.status === "completed") return "已修复并复测通过";
  if (retry && (retry.status === "pending" || retry.status === "running")) return "已安排修复与复测";
  const dependency = dependencyState(item.node.dependsOn ?? [], id => {
    const replacement = nodes[id]?.node.recoveredBy;
    return nodes[replacement ?? id];
  });
  if ((item.status === "pending" || item.status === "failed") && dependency.kind === "blocked") {
    return `前置未交付：${dependency.title}`;
  }
  if (item.status === "pending") return dependency.kind === "waiting" ? `等待前置：${dependency.title}` : "等待调度";
  if (item.status === "waiting_approval") return "等待审批";
  if (item.status === "failed" && item.node.failureSummary) return item.node.failureSummary;
  if (item.node.contextCompacting && item.status === "running") return "整理上下文";
  if (item.node.modelRetry && item.status === "running") return "模型请求正在重试";
  return item.latestPhase || (item.status === "completed" ? "已完成" : item.status === "failed" ? "执行失败" : "正在执行");
}

export function executionAttention(task: TaskSummary, overview: VisualOverview, board: readonly EphemeralBoardTaskView[]) {
  const round = Math.max(task.round ?? 1, overview.rounds[0] ?? 1, ...board.map(item => item.round ?? 1));
  const nodes = overview.nodes.filter(node => node.round === round);
  const handoffs = board.filter(item => (item.round ?? 1) === round);
  const closed = CLOSED.has(task.status);
  const failed = nodes.find(node => node.status === "failed" && !node.node.recoveredBy && !node.node.skipped);
  const blocker = !closed ? nodes.find(node => node.status === "pending"
    && dependencyState(node.node.dependsOn ?? [], id => overview.nodeMap[overview.nodeMap[id]?.node.recoveredBy ?? id]).kind === "blocked") : undefined;
  const workerFailure = handoffs.find(item => item.status === "failed" || item.status === "cancelled");
  const running = task.status === "running" ? nodes.find(node => node.status === "running") : undefined;
  const activeHandoff = task.status === "running" && (handoffs.find(item => item.status === "running")
    ?? handoffs.find(item => item.status === "claimed")
    ?? handoffs.find(item => item.status === "open"));
  return { round, nodes, handoffs, failed, blocker, workerFailure, running, activeHandoff };
}
