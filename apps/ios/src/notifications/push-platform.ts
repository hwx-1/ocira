import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { fetchExpoToken } from "@shared/src/notifications/expo-push";
import type { PushPlatform } from "@shared/src/notifications/push-platform";

export const pushPlatform: PushPlatform = {
  async fetchToken() {
    if (Constants.expoConfig?.extra?.iosRemoteNotifications !== true) {
      return { message: "当前 iOS 构建仅支持本地通知；离线推送需要启用 APNs 后重新构建" };
    }
    return fetchExpoToken("APNs", async projectId =>
      (await Notifications.getExpoPushTokenAsync({ projectId })).data);
  }
};
