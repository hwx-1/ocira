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
  if (value === "com.figma.Desktop") return "Figma";
  if (value === "com.myagent.desktop") return "Ocira";
  if (value === "com.apple.systempreferences") return "系统设置";
  return value.split(".").pop() || value || "桌面";
}

// Event history can contain old or untrusted error strings. Show only known categories.
const failureHints = new Map([
  ["screen_recording", "屏幕录制权限未生效。请在 macOS「隐私与安全 → 录屏与系统录音」中重新授权 Ocira，然后退出并重新打开。"],
  ["accessibility", "请在 macOS「隐私与安全 → 辅助功能」中允许 Ocira 操作键盘和鼠标。"],
  ["app_denied", "此应用未获授权，请检查「设置 → 电脑操控」中的应用范围。"],
  ["target_changed", "前台应用、窗口或显示器已变化。请切回目标窗口后重试。"],
  ["no_window", "未找到可截取的窗口，请先打开目标窗口。"],
  ["capture_failed", "无法截取或处理窗口图像，请在「设置 → 电脑操控」中测试截屏。"],
  ["vision_failed", "已截取窗口，但视觉模型未能分析画面。请检查模型的图像识别能力和连接。"],
  ["permission_changed", "本次操作的授权已变化，请检查当前权限。"],
  ["cancelled", "操作已取消。"]
]);

export function computerFailureHint(code: unknown) {
  return typeof code === "string" ? failureHints.get(code) : undefined;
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
    failureHint: status === "failed" ? computerFailureHint(event.failureCode) : undefined,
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
