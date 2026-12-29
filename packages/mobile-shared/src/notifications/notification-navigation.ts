import type { ImperativeRouter } from "expo-router";

interface NotificationData {
  taskId?: unknown;
  terminalId?: unknown;
  groupId?: unknown;
  pairingId?: unknown;
  approvalId?: unknown;
  type?: unknown;
}

/** 通知点击统一落到原任务；缺少 taskId 时回到任务页，避免打开空白页。 */
type NavigationRouter = Pick<ImperativeRouter, "push">;

export function routeNotificationData(router: NavigationRouter, raw: unknown): void {
  const data = (raw && typeof raw === "object" ? raw : {}) as NotificationData;
  const taskId = typeof data.taskId === "string" ? data.taskId : "";
  if (taskId && !taskId.startsWith("remote_")) {
    router.push({ pathname: "/task/[id]", params: { id: taskId, ...(typeof data.approvalId === "string" ? { approvalId: data.approvalId } : {}) } });
    return;
  }
  if (typeof data.approvalId === "string" && data.approvalId) {
    router.push({ pathname: "/(tabs)/tasks", params: { approvalId: data.approvalId } });
    return;
  }
  if (typeof data.terminalId === "string" && data.terminalId) {
    router.push({ pathname: "/terminal/[id]", params: { id: data.terminalId } });
    return;
  }
  if (data.type === "group.message" && typeof data.groupId === "string" && data.groupId && typeof data.pairingId === "string" && data.pairingId) {
    router.push({ pathname: "/group/[id]", params: { id: data.groupId, pairing: data.pairingId } });
    return;
  }
  router.push("/(tabs)/tasks");
}
