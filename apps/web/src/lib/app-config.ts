export type WebAppMode = "personal" | "commercial";

export const webConfig = {
  mode: (process.env.NEXT_PUBLIC_APP_MODE as WebAppMode) || "personal",
  /** 云端中继（apps/cloud-relay）HTTP 地址；WS 地址由它推导 */
  cloudApiUrl: (process.env.NEXT_PUBLIC_CLOUD_API_URL || "http://127.0.0.1:9600").replace(/\/$/, ""),
  /** 桌面安装包：走服务端 /api/download 动态跳转 GitHub 最新 Release，发新版无需改此处 */
  downloads: {
    macUniversal: "/api/download?platform=mac",
    winX64: "/api/download?platform=windows"
  }
};
