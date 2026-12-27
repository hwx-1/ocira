import type { PushPlatform } from "@shared/src/notifications/push-platform";
import device from "../device";
import { getDevicePushTokenAsync } from "./adapter";

export const pushPlatform: PushPlatform = {
  async fetchToken() {
    if (device.expoConfig.extra.harmonyRemoteNotifications) {
      try {
        const token = await getDevicePushTokenAsync();
        if (typeof token.data === "string" && token.data.trim()) return { token: token.data.trim(), message: null };
      } catch { /* No AppGallery credentials or system entitlement. */ }
    }
    return { message: "鸿蒙离线推送未配置或不可用，仍可使用在线通知" };
  }
};
