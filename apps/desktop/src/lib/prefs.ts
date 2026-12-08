/**
 * 桌面端个性化偏好：localStorage 持久化 + 立即生效（主题 / 强调色 / 字号 / 昵称 / 默认隔离 / 自动检查更新）。
 * 主题通过 <html data-theme> 切换 CSS 变量；强调色 data-accent；字号 data-fontsize（zoom 缩放）。
 */

export type ThemePref = "system" | "light" | "dark";
export type AccentPref = "ink" | "blue" | "green" | "purple";
export type FontSizePref = "s" | "m" | "l";

export interface DesktopPrefs {
  theme: ThemePref;
  accent: AccentPref;
  fontSize: FontSizePref;
  nickname: string;
  defaultIsolation: "local" | "worktree";
  autoCheckUpdate: boolean;
  cloudRelayUrl: string;
}

export const DEFAULT_PREFS: DesktopPrefs = {
  theme: "system",
  accent: "ink",
  fontSize: "m",
  nickname: "",
  defaultIsolation: "worktree",
  autoCheckUpdate: true,
  cloudRelayUrl: "https://relay.hwxzi.top"
};

const KEY = "myagent.desktop.prefs";
/** 与 Workspace 共用的默认隔离键：设置页修改后新会话立即沿用 */
export const ISOLATION_STORAGE_KEY = "myagent.desktop.isolation";

export function loadPrefs(): DesktopPrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    return { ...DEFAULT_PREFS, ...(JSON.parse(raw) as Partial<DesktopPrefs>) };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function savePrefs(prefs: DesktopPrefs) {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
    if (prefs.defaultIsolation === "local") localStorage.setItem(ISOLATION_STORAGE_KEY, "local");
    else localStorage.removeItem(ISOLATION_STORAGE_KEY);
  } catch {
    /* noop */
  }
}

export function resolveTheme(theme: ThemePref): "light" | "dark" {
  if (theme !== "system") return theme;
  return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyPrefs(prefs: DesktopPrefs) {
  const root = document.documentElement;
  root.dataset.theme = resolveTheme(prefs.theme);
  root.dataset.accent = prefs.accent;
  root.dataset.fontsize = prefs.fontSize;
}

/** 跟随系统主题时监听系统切换；返回取消订阅函数 */
export function watchSystemTheme(getPrefs: () => DesktopPrefs): () => void {
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const onChange = () => {
    const prefs = getPrefs();
    if (prefs.theme === "system") applyPrefs(prefs);
  };
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

/** 设置页修改后广播：侧栏昵称 / 默认隔离等跨组件即时刷新 */
export function notifyPrefsChanged() {
  window.dispatchEvent(new CustomEvent("myagent:prefs-changed"));
}