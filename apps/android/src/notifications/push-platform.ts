import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { Linking, Platform } from "react-native";

import { fetchExpoToken } from "@shared/src/notifications/expo-push";
import type { PushPermission } from "@shared/src/notifications/push";
import type { PushPlatform } from "@shared/src/notifications/push-platform";

// The FCM default in app.json and immediate local notifications must share
// this channel. Android 13+ needs a channel before requesting permission.
const TASK_CHANNEL = "ocira-tasks";
let creatingChannel: Promise<unknown> | undefined;

async function ensureTaskChannel(): Promise<void> {
  creatingChannel ??= Notifications.setNotificationChannelAsync(TASK_CHANNEL, {
    name: "任务与审批",
    description: "桌面任务状态和待审批请求",
    importance: Notifications.AndroidImportance.HIGH,
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
    sound: "default"
  }).catch((error) => {
    creatingChannel = undefined;
    throw error;
  });
  await creatingChannel;
}

async function grantedPermission(status: string): Promise<PushPermission> {
  // Runtime permission, the app switch and the channel switch are independent.
  if (status === "denied") return "denied";
  if (Number(Platform.Version) >= 26) {
    const channel = await Notifications.getNotificationChannelAsync(TASK_CHANNEL);
    if (channel?.importance === Notifications.AndroidImportance.NONE) return "channel-blocked";
  }
  return "granted";
}

async function openPushSettings(permission: PushPermission): Promise<void> {
  if (Number(Platform.Version) >= 26) {
    const extras = [{ key: "android.provider.extra.APP_PACKAGE", value: Constants.expoConfig?.android?.package ?? "com.ocira.android" }];
    const channel = permission === "channel-blocked";
    if (channel) extras.push({ key: "android.provider.extra.CHANNEL_ID", value: TASK_CHANNEL });
    try {
      await Linking.sendIntent(channel ? "android.settings.CHANNEL_NOTIFICATION_SETTINGS"
        : "android.settings.APP_NOTIFICATION_SETTINGS", extras);
      return;
    } catch { /* Some OEM settings apps only expose the app details screen. */ }
  }
  await Linking.openSettings();
}

async function expoToken(id: string): Promise<string> {
  const request = Notifications.getExpoPushTokenAsync({ projectId: id });
  // Play Services can remain pending indefinitely. A late result must not
  // switch a newer account/connection to a stale registration.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const token = await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("获取推送凭证超时，仍可使用在线通知")), 8_000);
      })
    ]);
    return token.data;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export const pushPlatform: PushPlatform = {
  channelId: TASK_CHANNEL,
  prepare: ensureTaskChannel,
  grantedPermission,
  openSettings: openPushSettings,
  async fetchToken() {
    if (Constants.expoConfig?.extra?.androidRemoteNotifications !== true) {
      return { message: "当前 Android 构建仅支持本地通知；离线推送需要配置 FCM 后重新构建" };
    }
    return fetchExpoToken("FCM / Google Play 服务", expoToken);
  }
};
