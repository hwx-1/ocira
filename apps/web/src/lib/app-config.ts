export type WebAppMode = "personal" | "commercial";

export const webConfig = {
  mode: (process.env.NEXT_PUBLIC_APP_MODE as WebAppMode) || "personal",
  defaultDaemonWsUrl: process.env.NEXT_PUBLIC_DAEMON_WS_URL || "ws://127.0.0.1:9527",
  /** 云端中继（apps/cloud-relay）HTTP 地址；WS 地址由它推导 */
  cloudApiUrl: (process.env.NEXT_PUBLIC_CLOUD_API_URL || "http://127.0.0.1:9600").replace(/\/$/, ""),
  downloads: {
    macArm64: "/downloads/MyAgent_0.1.0_aarch64.dmg",
    macX64: "/downloads/MyAgent_0.1.0_x64.dmg",
    winX64: "/downloads/MyAgent_0.1.0_x64-setup.exe"
  }
};
