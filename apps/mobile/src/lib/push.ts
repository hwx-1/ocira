import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

/**
 * 通知能力分两层：
 * - 在线通知（本地）：app 在后台但仍与桌面端保持连接时，由远控事件直接弹系统通知，只需要通知权限；
 * - 离线推送（Expo Push Service）：app 被杀也能收到，需要 EAS projectId + Apple 开发者账号的 APNs 凭证。
 * 没有付费开发者账号时，离线推送不可用，但在线通知照常工作——两者互不影响。
 */

export type PushPermission = "granted" | "denied" | "undetermined";

export interface PushState {
  /** 通知权限（在线通知的前提） */
  permission: PushPermission;
  /** 是否已拿到 Expo Push Token（离线推送可用） */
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

async function readPermission(): Promise<PushPermission> {
  const status = await Notifications.getPermissionsAsync();
  if (status.granted) return "granted";
  return status.canAskAgain ? "undetermined" : "denied";
}

async function fetchToken(): Promise<{ token?: string; message: string | null }> {
  if (Platform.OS !== "ios" && Platform.OS !== "android") {
    return { message: "当前平台不支持远程推送" };
  }
  if (Platform.OS === "ios" && Constants.expoConfig?.extra?.iosRemoteNotifications !== true) {
    return { message: "当前 iOS 构建仅支持本地通知；离线推送需要启用 APNs 后重新构建" };
  }
  const id = projectId();
  if (!id) return { message: "未配置 EAS projectId" };
  try {
    const token = await Notifications.getExpoPushTokenAsync({ projectId: id });
    return { token: token.data, message: null };
  } catch (err) {
    // 没有 APNs 凭证（未加入 Apple Developer Program）时这里会失败：降级为仅在线通知
    return {
      message: `当前构建未启用远程推送（需要 Apple 开发者账号与 APNs 凭证）：${
        err instanceof Error ? err.message : String(err)
      }`
    };
  }
}

/** 只读探测（不弹权限框）：连接就绪时静默调用 */
export async function getPushState(): Promise<PushState> {
  const permission = await readPermission();
  if (permission !== "granted") return { permission, remote: false, remoteMessage: null };
  const { token, message } = await fetchToken();
  return { permission, remote: Boolean(token), remoteMessage: token ? null : message, token };
}

/** 用户主动开启：申请通知权限后尝试拿推送 token（失败不抛，只记录原因） */
export async function setupPush(): Promise<PushState> {
  let permission = await readPermission();
  if (permission !== "granted") {
    const asked = await Notifications.requestPermissionsAsync();
    permission = asked.granted ? "granted" : asked.canAskAgain ? "undetermined" : "denied";
  }
  if (permission !== "granted") return { permission, remote: false, remoteMessage: null };
  const { token, message } = await fetchToken();
  return { permission, remote: Boolean(token), remoteMessage: token ? null : message, token };
}

/** 立即弹一条本地通知（app 在后台但仍连着桌面端时使用） */
export async function notifyLocal(title: string, body: string, data?: Record<string, unknown>): Promise<void> {
  try {
    await Notifications.scheduleNotificationAsync({
      content: { title, body, data: data ?? {} },
      trigger: null
    });
  } catch {
    // 通知失败不影响主流程
  }
}
