/**
 * 工作台个性化偏好：localStorage 持久化 + 立即生效。
 * 字号通过 <html> 的 zoom 缩放，主题写入 data-theme；昵称字段同时作为访客偏好与云端资料的本地镜像。
 */

export type FontSizePref = "s" | "m" | "l";
export type ThemePref = "system" | "light" | "dark";
export type SendShortcutPref = "enter" | "modEnter";

export interface WebPrefs {
  fontSize: FontSizePref;
  nickname: string;
  theme: ThemePref;
  sendShortcut: SendShortcutPref;
}

export const DEFAULT_PREFS: WebPrefs = {
  fontSize: "m",
  nickname: "",
  theme: "system",
  sendShortcut: "enter"
};

const KEY = "myagent.web.prefs";
const ZOOM: Record<FontSizePref, string> = { s: "0.92", m: "1", l: "1.1" };

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && allowed.includes(value as T) ? (value as T) : fallback;
}

export function loadPrefs(): WebPrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Partial<WebPrefs> | null;
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_PREFS };
    return {
      fontSize: oneOf(parsed.fontSize, ["s", "m", "l"], DEFAULT_PREFS.fontSize),
      nickname: typeof parsed.nickname === "string" ? parsed.nickname.slice(0, 32) : DEFAULT_PREFS.nickname,
      theme: oneOf(parsed.theme, ["system", "light", "dark"], DEFAULT_PREFS.theme),
      sendShortcut: oneOf(parsed.sendShortcut, ["enter", "modEnter"], DEFAULT_PREFS.sendShortcut)
    };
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
  const root = document.documentElement;
  root.style.zoom = ZOOM[prefs.fontSize] ?? "1";

  const theme =
    prefs.theme === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : prefs.theme;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
}

/** 离开工作台时清理：官网等未加载偏好的页面继续使用默认浅色。 */
export function clearAppliedPrefs() {
  const root = document.documentElement;
  delete root.dataset.theme;
  root.style.colorScheme = "";
  root.style.zoom = "";
}

/** 偏好变更广播：跨组件即时刷新 */
export const PREFS_EVENT = "myagent:prefs-changed";

export function notifyPrefsChanged() {
  window.dispatchEvent(new Event(PREFS_EVENT));
}
