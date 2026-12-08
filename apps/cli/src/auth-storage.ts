import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AuthSession } from "@myagent/protocol-sdk";

/**
 * CLI 会话凭证持久化：与 Daemon 同机运行，落在 MYAGENT_HOME（默认 ~/.myagent）。
 * 只存 Daemon 签发的会话 Token（文件权限 600），访问密码明文永不落盘。
 */

const homeDir = process.env.MYAGENT_HOME || path.join(os.homedir(), ".myagent");
const sessionFile = path.join(homeDir, "cli-session.json");

export const CLI_DEVICE_NAME = "终端 CLI";

export interface StoredCliSession {
  token: string;
  expiresAt: number;
}

export function loadCliSession(): StoredCliSession | null {
  try {
    const raw = JSON.parse(fs.readFileSync(sessionFile, "utf8")) as Partial<StoredCliSession>;
    if (!raw.token || !raw.expiresAt || raw.expiresAt <= Date.now()) return null;
    return { token: raw.token, expiresAt: raw.expiresAt };
  } catch {
    return null;
  }
}

export function saveCliSession(session: AuthSession) {
  try {
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(
      sessionFile,
      JSON.stringify({ token: session.token, expiresAt: session.expiresAt }, null, 2),
      { encoding: "utf8", mode: 0o600 }
    );
  } catch {
    /* 写入失败不影响本次会话 */
  }
}

export function clearCliSession() {
  try {
    fs.unlinkSync(sessionFile);
  } catch {
    /* noop */
  }
}