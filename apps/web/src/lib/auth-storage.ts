import type { AuthSession } from "@myagent/protocol-sdk";

/**
 * Web 工作台会话凭证持久化（浏览器 localStorage）。
 * 只存 Daemon 签发的会话 Token，访问密码明文永不落盘。
 */

const TOKEN_KEY = "myagent.web.auth.token";
const EXPIRES_KEY = "myagent.web.auth.expiresAt";

export const WEB_DEVICE_NAME = "Web 工作台";

export interface StoredWebSession {
  token: string;
  expiresAt: number;
}

export function loadWebSession(): StoredWebSession | null {
  try {
    const token = localStorage.getItem(TOKEN_KEY);
    const expiresAt = Number(localStorage.getItem(EXPIRES_KEY) || 0);
    if (!token || !expiresAt || expiresAt <= Date.now()) return null;
    return { token, expiresAt };
  } catch {
    return null;
  }
}

export function saveWebSession(session: AuthSession) {
  try {
    localStorage.setItem(TOKEN_KEY, session.token);
    localStorage.setItem(EXPIRES_KEY, String(session.expiresAt));
  } catch {
    /* 隐私模式等写入失败不影响本次会话 */
  }
}

export function clearWebSession() {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(EXPIRES_KEY);
  } catch {
    /* noop */
  }
}