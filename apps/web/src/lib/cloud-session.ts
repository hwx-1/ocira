import type { CloudSession } from "@myagent/protocol-sdk";

/**
 * 云端账号会话持久化（浏览器 localStorage）。
 * accessToken 短期有效，refreshToken 用于静默续期；登录采用邮箱验证码 / OAuth，本地不存任何密码。
 */

const SESSION_KEY = "myagent.cloud.session";

/** 会话变更事件：page 监听后重建客户端 */
export const CLOUD_SESSION_EVENT = "myagent-cloud-session-changed";

export function notifyCloudSessionChanged() {
  window.dispatchEvent(new Event(CLOUD_SESSION_EVENT));
}

export function loadCloudSession(): CloudSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const session = JSON.parse(raw) as CloudSession;
    if (!session.accessToken || !session.refreshToken) return null;
    if (session.refreshExpiresAt <= Date.now()) {
      clearCloudSession();
      return null;
    }
    return session;
  } catch {
    return null;
  }
}

export function saveCloudSession(session: CloudSession) {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    /* 隐私模式写入失败不影响本次会话 */
  }
  notifyCloudSessionChanged();
}

export function clearCloudSession() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    /* noop */
  }
}