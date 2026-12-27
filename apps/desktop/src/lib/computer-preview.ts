import type { ApprovalItem, ComputerActionEntry, TaskDetail } from "./workspace-types";

export const actionLabels = new Map([
  ["computer.apps", "查看授权应用"], ["computer.activate", "打开或切换应用"],
  ["computer.cursor", "查看鼠标位置"], ["computer.wait", "等待界面响应"],
  ["computer.move", "鼠标悬停"], ["computer.drag", "鼠标拖动"],
  ["computer.screenshot", "截屏观察"], ["computer.click", "鼠标点击"],
  ["computer.type", "输入文本"], ["computer.keys", "发送按键"], ["computer.scroll", "页面滚动"]
]);

export function formatAppLabel(bundleId: string) {
  const value = bundleId.trim();
  return value.split(".").pop() || value || "桌面";
}

export function formatActionLabel(type: string) {
  return actionLabels.get(type) ?? (type === "computer.session" ? "远程桌面会话" : "桌面操控");
}

export function isRemoteApproval(item: ApprovalItem) {
  return item.actionType.startsWith("computer.") &&
    (item.taskId.startsWith("remote_") || item.payload.source === "remote" || item.actionType === "computer.session");
}

function frameUrl(value: unknown) {
  return typeof value === "string" && value.length <= 4 * 1024 * 1024 &&
    /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : undefined;
}

export function unfinished(action: ComputerActionEntry) {
  return action.status === "awaiting_approval" || action.status === "running";
}

/** 仅保留界面必要字段。文本、按键、命令、描述、原因和原始错误都可能含敏感内容。 */
export function mergeComputerAction(
  list: ComputerActionEntry[], event: Record<string, unknown>, round: number, ended: boolean
) {
  const { taskId, actionId, status } = event;
  if (typeof taskId !== "string" || !taskId || taskId.startsWith("remote_") ||
      typeof actionId !== "string" || !actionId || ended ||
      (status !== "awaiting_approval" && status !== "running" && status !== "completed" && status !== "failed")) return list;
  const prev = list.find(a => a.taskId === taskId && a.actionId === actionId);
  const actionType = event.actionType ?? prev?.actionType;
  if (typeof actionType !== "string" || !actionLabels.has(actionType)) return list;
  if (prev && (prev.round !== round || prev.actionType !== actionType || !unfinished(prev) ||
      (prev.status === "running" && status === "awaiting_approval"))) return list;
  const timestamp = typeof event.timestamp === "number" ? event.timestamp : Date.now();
  const frame = status === "running" || status === "completed" ? frameUrl(event.screenshotDataUrl) : undefined;
  const entry: ComputerActionEntry = {
    taskId, actionId, round, actionType, status, timestamp,
    frontApp: typeof event.frontApp === "string" ? event.frontApp : prev?.frontApp ?? "",
    rejected: status === "failed" && typeof event.error === "string" && event.error.startsWith("用户拒绝"),
    x: typeof event.x === "number" ? event.x : prev?.x,
    y: typeof event.y === "number" ? event.y : prev?.y,
    toX: typeof event.toX === "number" ? event.toX : prev?.toX,
    toY: typeof event.toY === "number" ? event.toY : prev?.toY,
    direction: event.direction === "up" || event.direction === "down" ||
      event.direction === "left" || event.direction === "right" ? event.direction : prev?.direction,
    amount: typeof event.amount === "number" ? event.amount : prev?.amount,
    logicalWidth: typeof event.logicalWidth === "number" ? event.logicalWidth : prev?.logicalWidth,
    logicalHeight: typeof event.logicalHeight === "number" ? event.logicalHeight : prev?.logicalHeight,
    screenshotDataUrl: status === "failed" ? undefined : frame ?? prev?.screenshotDataUrl,
    capturedAt: frame && prev?.screenshotDataUrl !== frame ? timestamp : prev?.capturedAt
  };
  const result = prev ? list.map(a => a === prev ? entry : a) : [...list, entry];
  // 仅保留最近两张已授权截图；其余动作保留轻量记录，早期轮次不会丢失。
  if (frame) {
    let kept = 0;
    for (let i = result.length - 1; i >= 0; --i) {
      const a = result[i];
      if (a.screenshotDataUrl && ++kept > 2) result[i] = { ...a, screenshotDataUrl: undefined };
    }
  }
  return result;
}

export interface ComputerTask { id: string; status: string; label?: string }

export function taskLive(status: string) {
  return ["running", "queued", "waiting_approval", "awaiting_approval"].includes(status);
}

export function actionsFor(taskId: string, detail?: TaskDetail, round?: number) {
  return detail?.computerActions?.filter(a => a.taskId === taskId && (round === undefined || round === a.round)) ?? [];
}

export function actionStatus(a: ComputerActionEntry, live: boolean, connected: boolean) {
  if (a.status === "completed") return "已完成";
  if (a.status === "failed") return a.rejected ? "已拒绝" : "失败";
  if (!live) return "未完成";
  if (!connected) return "连接已断开";
  return a.status === "running" ? "执行中" : "等待确认";
}

/** 仅从当前会话明确关联的任务选取。审批没有 actionId，因此独立展示审批本身，绝不按时间猜测匹配。 */
export function selectComputerActivity(
  tasks: ComputerTask[], details: Record<string, TaskDetail>, approvals: ApprovalItem[]
) {
  const visible = new Map(tasks.map(t => [t.id, t]));
  const active = (id: string) => taskLive(visible.get(id)?.status ?? "") && !details[id]?.finished;
  const pending = approvals.filter(a => a.approvalId && active(a.taskId) && actionLabels.has(a.actionType) && !isRemoteApproval(a));
  const executing = [...visible.values()].flatMap(task => active(task.id)
    ? actionsFor(task.id, details[task.id], details[task.id]?.computerRound ?? 1).filter(unfinished) : [])
    .sort((a, b) => b.timestamp - a.timestamp);
  return { pending, executing };
}
