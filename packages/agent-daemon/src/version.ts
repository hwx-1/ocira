import fs from "node:fs";

/**
 * 引擎版本号：Bun 编译为单文件 Sidecar 后 import.meta.url 指向 $bunfs 虚拟路径，
 * 读 package.json 会 ENOENT（曾导致打包版 sidecar 启动即崩），这里降级为占位版本。
 */
function readVersion(): string {
  try {
    const raw = fs.readFileSync(new URL("../package.json", import.meta.url), "utf8");
    return (JSON.parse(raw) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const DAEMON_VERSION = readVersion();

/** 桌面端拉起 sidecar 时注入的应用版本，用于跨版本复用校验（/health） */
export const APP_VERSION = process.env.MYAGENT_APP_VERSION ?? "";
