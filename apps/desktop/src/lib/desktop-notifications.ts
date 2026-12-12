import { isTauri } from "@tauri-apps/api/core";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";

export function supportsNotifications(): boolean {
  return typeof Notification !== "undefined";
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

export async function deliverDesktopNotification(title: string, body: string): Promise<void> {
  if (!(await hasNotificationPermission())) return;
  if (isTauri()) sendNotification({ title, body });
  else new Notification(title, { body });
}
