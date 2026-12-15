import { isSystemNodeId, type TaskDetail, type TaskSummary } from "../../lib/workspace-types";
import { describeCurrentActivity } from "../thread/activity-model";

/** Same event snapshot as the main task thread. Never poll or copy raw model output. */
export function rewriteProgress(
  status: TaskSummary["status"] | undefined,
  detail: TaskDetail | undefined,
  approval: boolean
): string {
  switch (detail?.finished ?? status) {
    case "queued": return "排队中";
    case "completed": return "任务已完成";
    case "failed": return "任务失败";
    case "interrupted": return "任务中断";
    case "cancelled": return "已取消";
    case "waiting_input": return "等待你的回答";
  }
  const nodes = Object.values(detail?.nodes ?? {});
  if (approval || nodes.some(n => n.status === "waiting_approval")) return "等待你的审批";
  const running = nodes.filter(n => n.status === "running");
  const retry = running.find(n => n.modelRetry)?.modelRetry;
  if (retry) return `自动重试 ${retry.attempt}/${retry.limit}`;
  if (running.some(n => n.contextCompacting)) return "正在整理上下文";
  const node = running.find(n => !isSystemNodeId(n.nodeId));
  if (!node) {
    if (running.some(n => /summary/.test(n.nodeId))) return "正在汇总结果";
    if (running.length) return "正在规划";
    return detail?.loaded ? "等待执行进展" : "已派发，正在同步进展";
  }
  if (node.isVerificationStep) return "正在验证改动";
  return describeCurrentActivity(node.steps);
}
