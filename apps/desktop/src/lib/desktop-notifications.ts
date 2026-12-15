import { isTauri } from "@tauri-apps/api/core";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";

export function supportsNotifications(): boolean {
  // The Tauri notification plugin installs the same constructor in its WebView.
  return typeof Notification === "function";
}

export async function hasNotificationPermission(): Promise<boolean> {
  if (!supportsNotifications()) return false;
  return isTauri() ? isPermissionGranted() : Notification.permission === "granted";
}

export async function requestNotificationPermission(): Promise<boolean> {
  if (!supportsNotifications()) return false;
  const result = isTauri() ? await requestPermission() : await Notification.requestPermission();
  return result === "granted";
}

export type NotificationAccess = "granted" | "denied" | "prompt";
export async function notificationAccess(): Promise<NotificationAccess> {
  if (await hasNotificationPermission()) return "granted";
  return supportsNotifications() && Notification.permission === "denied" ? "denied" : "prompt";
}

/** true means submission to the notification API, not observed OS delivery. */
export async function deliverDesktopNotification(title: string, body: string): Promise<boolean> {
  if (!(await hasNotificationPermission())) return false;
  if (isTauri()) sendNotification({ title, body });
  else new Notification(title, { body });
  return true;
}
