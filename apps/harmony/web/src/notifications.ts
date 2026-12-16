import { id, invoke, listen } from "./bridge";

type Permission = { granted: boolean; canAskAgain: boolean };
type Content = { title: string; body: string; data: Record<string, unknown> };
type Response = {
  notification: { request: { identifier: string; content: { data: unknown } } };
  actionIdentifier: string;
};
export const getPermissionsAsync = () => invoke<Permission>("permissions.check", { name: "notifications" });
export const requestPermissionsAsync = () => invoke<Permission>("permissions.request", { name: "notifications" });
export const getExpoPushTokenAsync = async () => { throw new Error("鸿蒙不使用 Expo Push 服务"); };

type Handler = { handleNotification: () => Promise<{ shouldShowAlert: boolean }> };
let handler: Handler | undefined;
export function setNotificationHandler(value: Handler) { handler = value; }
export async function scheduleNotificationAsync({ content }: { content: Content }) {
  if (!handler || (await handler.handleNotification()).shouldShowAlert) {
    await invoke("notification.publish", content);
  }
}

let pending: Response | null = null;
export function addNotificationResponseReceivedListener(callback: (response: Response) => void) {
  const remove = listen("notification", data => {
    pending = { notification: { request: { identifier: id(), content: { data } } }, actionIdentifier: "open" };
    callback(pending);
  });
  // Native stores the launch Want until the auth gate has subscribed.
  void invoke("ready").catch(() => {});
  return { remove };
}
export async function getLastNotificationResponseAsync() { return pending; }
export async function clearLastNotificationResponseAsync() { pending = null; }

// This branch is guarded by Platform.OS === 'android' in shared push.ts;
// NEXT publishes through Notification Kit, not Android notification channels.
export const AndroidImportance = { HIGH: 4, NONE: 2 };
export async function getNotificationChannelAsync() { return null; }
export const AndroidNotificationVisibility = { PRIVATE: 0 };
export async function setNotificationChannelAsync() {
  throw new Error("鸿蒙平台使用系统通知服务");
}

export async function getDevicePushTokenAsync() {
  const data = await invoke<string>("notification.token");
  if (!data) throw new Error("Push Kit 未提供可用令牌");
  return { data, type: "harmony" };
}
