export type WebAppMode = "personal" | "commercial";

export const webConfig = {
  mode: (process.env.NEXT_PUBLIC_APP_MODE as WebAppMode) || "personal",
  /** 云端中继（apps/cloud-relay）HTTP 地址；WS 地址由它推导 */
  cloudApiUrl: (process.env.NEXT_PUBLIC_CLOUD_API_URL || "http://127.0.0.1:9600").replace(/\/$/, ""),
  /** 桌面安装包：GitHub Release 资产（macOS universal 双架构通用） */
  downloads: {
    macUniversal: "https://github.com/hwx-1/ocira/releases/download/v0.2.2/MyAgent_0.2.2_universal.dmg",
    winX64: "https://github.com/hwx-1/ocira/releases/download/v0.2.2/MyAgent_0.2.2_x64-setup.exe"
  }
};
