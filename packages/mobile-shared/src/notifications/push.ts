import * as Notifications from "expo-notifications";
import { Linking } from "react-native";
import { pushPlatform } from "@/notifications/push-platform";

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

async function effectivePermission(status: Notifications.NotificationPermissionsStatus): Promise<PushPermission> {
  if (!status.granted) return status.canAskAgain ? "undetermined" : "denied";
  return pushPlatform.grantedPermission?.(status.status) ?? "granted";
}

export async function readPushPermission(): Promise<PushPermission> {
  await pushPlatform.prepare?.();
  return effectivePermission(await Notifications.getPermissionsAsync());
}

export async function openPushSettings(permission: PushPermission): Promise<void> {
  if (pushPlatform.openSettings) return pushPlatform.openSettings(permission);
  await Linking.openSettings();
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
  const { token, message } = await pushPlatform.fetchToken();
  return { permission, remote: Boolean(token), remoteMessage: token ? null : message, token };
}

/** 用户主动开启：申请通知权限后尝试拿推送 token（失败不抛，只记录原因） */
export async function setupPush(): Promise<PushState> {
  let permission = await readPushPermission();
  if (permission === "undetermined") {
    permission = await effectivePermission(await Notifications.requestPermissionsAsync());
  }
  if (permission !== "granted") return { permission, remote: false, remoteMessage: null };
  const { token, message } = await pushPlatform.fetchToken();
  return { permission, remote: Boolean(token), remoteMessage: token ? null : message, token };
}

/** 立即弹一条本地通知（app 在后台但仍连着桌面端时使用） */
export async function notifyLocal(title: string, body: string, data?: Record<string, unknown>,
  stillCurrent?: () => boolean): Promise<boolean> {
  try {
    if (stillCurrent) {
      // A task cue may outlive a pairing switch or permission revocation.
      if ((await readPushPermission()) !== "granted" || !stillCurrent()) return false;
    } else await pushPlatform.prepare?.();
    await Notifications.scheduleNotificationAsync({
      content: { title, body, data: data ?? {} },
      trigger: pushPlatform.channelId ? { channelId: pushPlatform.channelId } : null
    });
    return true;
  } catch {
    return false;
  }
}
