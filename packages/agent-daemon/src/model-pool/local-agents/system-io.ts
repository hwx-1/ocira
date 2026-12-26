import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { IS_MAC } from "./platform.js";
import { localCliEnv, pathExists } from "./discovery.js";

export function execCapture(cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { env: localCliEnv(cmd), timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 256 }, (err, stdout) => {
        resolve({ ok: !err, stdout: String(stdout || "").trim() });
      });
    } catch {
      resolve({ ok: false, stdout: "" });
    }
  });
}

export async function readVersion(binPath: string): Promise<string | undefined> {
  const { ok, stdout } = await execCapture(binPath, ["--version"], 6000);
  if (!ok || !stdout) return undefined;
  return stdout.split("\n")[0].trim().slice(0, 80);
}

/** 安全读取 macOS .app 包版本号（仅读 Info.plist，不启动桌面应用） */
export async function readMacAppVersion(appPath: string): Promise<string | undefined> {
  if (!IS_MAC || !appPath.endsWith(".app")) return undefined;
  const plistPath = path.join(appPath, "Contents", "Info.plist");
  if (!pathExists(plistPath)) return undefined;
  const raw = readTextSafe(plistPath);
  if (raw && raw.includes("CFBundleShortVersionString")) {
    const match = raw.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
    if (match?.[1]) return match[1].trim().slice(0, 64);
  }
  const { ok, stdout } = await execCapture("plutil", ["-convert", "json", "-o", "-", plistPath], 3000);
  if (!ok || !stdout) return undefined;
  try {
    const parsed = JSON.parse(stdout) as { CFBundleShortVersionString?: string; CFBundleVersion?: string };
    return (parsed.CFBundleShortVersionString || parsed.CFBundleVersion)?.trim().slice(0, 64);
  } catch {
    return undefined;
  }
}

export function readJsonSafe(filePath: string): Record<string, any> | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

export function readTextSafe(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}
