import type { AuthSession } from "@myagent/protocol-sdk";

/**
 * 本机引擎会话凭证本地持久化（Tauri WebView localStorage，随应用数据目录持久化）。
 * 只存 Daemon 签发的会话 Token，访问密码明文永不落盘。
 */

const TOKEN_KEY = "myagent.auth.token";
const EXPIRES_KEY = "myagent.auth.expiresAt";
const DEVICE_KEY = "myagent.auth.deviceName";

export const DEVICE_NAME = "Ocira 桌面端";

export interface StoredSession {
  token: string;
  expiresAt: number;
  deviceName: string;
}

export function loadSession(): StoredSession | null {
  try {
    const token = localStorage.getItem(TOKEN_KEY);
    const expiresAt = Number(localStorage.getItem(EXPIRES_KEY) || 0);
    const deviceName = localStorage.getItem(DEVICE_KEY) || DEVICE_NAME;
    if (!token || !expiresAt || expiresAt <= Date.now()) return null;
    return { token, expiresAt, deviceName };
  } catch {
    return null;
  }
}

export function saveSession(session: AuthSession) {
  try {
    localStorage.setItem(TOKEN_KEY, session.token);
    localStorage.setItem(EXPIRES_KEY, String(session.expiresAt));
    localStorage.setItem(DEVICE_KEY, session.deviceName);
  } catch {
    /* 隐私模式等极端场景下写入失败不影响本次会话 */
  }
}

export function clearSession() {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(EXPIRES_KEY);
    localStorage.removeItem(DEVICE_KEY);
  } catch {
    /* noop */
  }
}
