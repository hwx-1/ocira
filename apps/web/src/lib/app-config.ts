export type WebAppMode = "personal" | "commercial";

export const webConfig = {
  mode: (process.env.NEXT_PUBLIC_APP_MODE as WebAppMode) || "personal",
  /** 云端账号 / 云网关（apps/cloud-relay）HTTP 地址 */
  cloudApiUrl: (process.env.NEXT_PUBLIC_CLOUD_API_URL || "http://127.0.0.1:9600").replace(/\/$/, ""),
  /** 桌面安装包：走服务端 /api/download 动态跳转 GitHub 最新 Release，发新版无需改此处 */
  downloads: {
    macAppleSilicon: { label: "Mac M 系列 · ARM64 (.dmg)", href: "/api/download?platform=mac&arch=arm64" },
    macIntel: { label: "Mac Intel · x64 (.dmg)", href: "/api/download?platform=mac&arch=x64" },
    winX64: { label: "Windows · x64 (.exe)", href: "/api/download?platform=windows&arch=x64" }
  }
};
