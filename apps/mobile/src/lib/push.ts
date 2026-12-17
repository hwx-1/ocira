import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { Linking, Platform } from "react-native";

/**
 * 通知能力分两层：
 * - 在线通知（本地）：app 在后台但仍与桌面端保持连接时，由远控事件直接弹系统通知，只需要通知权限；
 * - 离线推送（Expo Push Service）：app 被杀也能收到，需要 EAS projectId 和对应平台的凭证（APNs / FCM）。
 * 未配置离线推送，仍可使用在线通知。
 */

export type PushPermission = "granted" | "denied" | "undetermined" | "channel-blocked";

export interface PushState {
  /** 通知权限（在线通知的前提） */
  permission: PushPermission;
  /** 是否具备离线推送凭证（仍须完成桌面注册） */
  remote: boolean;
  /** 离线推送不可用的原因；可用时为 null */
  remoteMessage: string | null;
  token?: string;
}

export function configureNotificationHandler(): void {
  Notifications.setNotificationHandler({
    handleNotification: async () =>
      ({
        shouldShowAlert: true,
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: false
      }) as Notifications.NotificationBehavior
  });
}

function projectId(): string | undefined {
  const extra = Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined;
  const easConfig = (Constants as { easConfig?: { projectId?: string } }).easConfig;
  return extra?.eas?.projectId ?? easConfig?.projectId ?? process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
}

// The FCM default in app.json and immediate local notifications must share
// this channel. Android 13+ needs a channel before requesting permission.
const TASK_CHANNEL = "ocira-tasks";
let creatingChannel: Promise<unknown> | undefined;

async function ensureTaskChannel(): Promise<void> {
  if (Platform.OS !== "android") return;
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

async function effectivePermission(status: Notifications.NotificationPermissionsStatus): Promise<PushPermission> {
  if (!status.granted) return status.canAskAgain ? "undetermined" : "denied";
  if (Platform.OS === "android") {
    // The runtime grant, global app switch, and per-channel switch are independent.
    if (status.status === "denied") return "denied";
    if (Number(Platform.Version) >= 26) {
      const channel = await Notifications.getNotificationChannelAsync(TASK_CHANNEL);
      if (channel?.importance === Notifications.AndroidImportance.NONE) return "channel-blocked";
    }
  }
  return "granted";
}

/** Read fresh channel settings after returning from Android's system UI, without asking permission. */
export async function readPushPermission(): Promise<PushPermission> {
  await ensureTaskChannel();
  return effectivePermission(await Notifications.getPermissionsAsync());
}

export async function openPushSettings(permission: PushPermission): Promise<void> {
  if (Platform.OS === "android" && Number(Platform.Version) >= 26) {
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
  if (Platform.OS !== "android") return (await request).data;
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

async function fetchToken(): Promise<{ token?: string; message: string | null }> {
  if ((Platform.OS as string) === "harmony") {
    if (Constants.expoConfig?.extra?.harmonyRemoteNotifications === true) {
      try {
        const token = await Notifications.getDevicePushTokenAsync();
        if (typeof token.data === "string" && token.data.trim()) return { token: token.data.trim(), message: null };
      } catch { /* No AppGallery credentials or system entitlement. */ }
    }
    return { message: "鸿蒙离线推送未配置或不可用，仍可使用在线通知" };
  }
  if (Platform.OS !== "ios" && Platform.OS !== "android") {
    return { message: "当前平台不支持远程推送" };
  }
  if (Platform.OS === "ios" && Constants.expoConfig?.extra?.iosRemoteNotifications !== true) {
    return { message: "当前 iOS 构建仅支持本地通知；离线推送需要启用 APNs 后重新构建" };
  }
  if (Platform.OS === "android" && Constants.expoConfig?.extra?.androidRemoteNotifications !== true) {
    return { message: "当前 Android 构建仅支持本地通知；离线推送需要配置 FCM 后重新构建" };
  }
  const id = projectId();
  if (!id) return { message: "未配置 EAS projectId" };
  try {
    return { token: await expoToken(id), message: null };
  } catch (err) {
    // Token acquisition is optional, e.g. an Android device without Play services.
    return {
      message: `离线推送暂不可用（${Platform.OS === "android" ? "FCM / Google Play 服务" : "APNs"}）：${
        err instanceof Error ? err.message : String(err)
      }`
    };
  }
}

/** 只读探测（不弹权限框）：连接就绪时静默调用 */
export async function getPushState(): Promise<PushState> {
  let permission: PushPermission;
  try {
    permission = await readPushPermission();
  } catch {
    // A broken or missing notification service must not abort reconnection.
    return { permission: "undetermined", remote: false, remoteMessage: "无法读取系统通知设置" };
  }
  if (permission !== "granted") return { permission, remote: false, remoteMessage: null };
  const { token, message } = await fetchToken();
  return { permission, remote: Boolean(token), remoteMessage: token ? null : message, token };
}

/** 用户主动开启：申请通知权限后尝试拿推送 token（失败不抛，只记录原因） */
export async function setupPush(): Promise<PushState> {
  let permission = await readPushPermission();
  if (permission === "undetermined") {
    permission = await effectivePermission(await Notifications.requestPermissionsAsync());
  }
  if (permission !== "granted") return { permission, remote: false, remoteMessage: null };
  const { token, message } = await fetchToken();
  return { permission, remote: Boolean(token), remoteMessage: token ? null : message, token };
}

/** 立即弹一条本地通知（app 在后台但仍连着桌面端时使用） */
export async function notifyLocal(title: string, body: string, data?: Record<string, unknown>,
  stillCurrent?: () => boolean): Promise<void> {
  try {
    if (stillCurrent) {
      // A task cue may outlive a pairing switch or permission revocation.
      if ((await readPushPermission()) !== "granted" || !stillCurrent()) return;
    } else await ensureTaskChannel();
    await Notifications.scheduleNotificationAsync({
      content: { title, body, data: data ?? {} },
      trigger: Platform.OS === "android" ? { channelId: TASK_CHANNEL } : null
    });
  } catch {
    // 通知失败不影响主流程
  }
}
