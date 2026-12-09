/**
 * 工作台个性化偏好：localStorage 持久化 + 立即生效（字号 / 昵称 / 默认隔离）。
 * 字号通过 <html> 的 zoom 缩放；默认隔离决定新建任务的初始执行方式。
 */

export type FontSizePref = "s" | "m" | "l";

export interface WebPrefs {
  fontSize: FontSizePref;
  nickname: string;
  defaultIsolation: "local" | "worktree";
}

export const DEFAULT_PREFS: WebPrefs = {
  fontSize: "m",
  nickname: "",
  defaultIsolation: "worktree"
};

const KEY = "myagent.web.prefs";
const ZOOM: Record<FontSizePref, string> = { s: "0.92", m: "1", l: "1.1" };

export function loadPrefs(): WebPrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    return { ...DEFAULT_PREFS, ...(JSON.parse(raw) as Partial<WebPrefs>) };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function savePrefs(prefs: WebPrefs) {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    /* 隐私模式写入失败不影响本次会话 */
  }
  applyPrefs(prefs);
  notifyPrefsChanged();
}

export function applyPrefs(prefs: WebPrefs) {
  document.documentElement.style.zoom = ZOOM[prefs.fontSize] ?? "1";
}

/** 偏好变更广播：侧栏昵称 / 新建任务默认隔离等跨组件即时刷新 */
export const PREFS_EVENT = "myagent:prefs-changed";

export function notifyPrefsChanged() {
  window.dispatchEvent(new Event(PREFS_EVENT));
}
