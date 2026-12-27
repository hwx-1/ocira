import type { PushPermission } from "./push";

// Each app supplies the implementation through its @/notifications/push-platform alias.
export interface PushPlatform {
  channelId?: string;
  prepare?: () => Promise<void>;
  grantedPermission?: (status: string) => Promise<PushPermission>;
  openSettings?: (permission: PushPermission) => Promise<void>;
  fetchToken: () => Promise<{ token?: string; message: string | null }>;
}

export declare const pushPlatform: PushPlatform;
