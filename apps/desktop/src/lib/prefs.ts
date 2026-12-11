/**
 * 桌面端个性化偏好：localStorage 持久化 + 立即生效。
 * 主题通过 <html data-theme> 切换 CSS 变量；强调色 data-accent；字号 data-fontsize（zoom 缩放）；
 * 语言走 lib/i18n；自定义背景色直接覆盖 --bg-main / --bg-sidebar。
 * 这里只放「本机设备级」偏好；影响引擎行为的项在引擎设置（settings.* RPC）里。
 */

import { detectLanguage, setLanguage, type Language } from "./i18n";

export type ThemePref = "system" | "light" | "dark";
export type AccentPref = "ink" | "blue" | "green" | "purple";
export type FontSizePref = "s" | "m" | "l";
export type LanguagePref = "system" | "zh" | "en";
export type SendShortcut = "enter" | "modEnterMultiline" | "modEnter";

export interface VoiceRecording {
  text: string;
  at: number;
}

export interface DesktopPrefs {
  theme: ThemePref;
  accent: AccentPref;
  fontSize: FontSizePref;
  nickname: string;
  defaultIsolation: "local" | "worktree";
  autoCheckUpdate: boolean;
  cloudRelayUrl: string;
  /** 界面语言（只覆盖设置页与主框架） */
  language: LanguagePref;
  /** 自定义主区域背景色（空 = 跟随主题） */
  background: string;
  /** 自定义侧栏背景色（空 = 跟随主题） */
  sidebarBackground: string;
  /** 文件默认打开方式（外部应用名或路径，空 = 系统默认） */
  defaultFileOpener: string;
  /** 默认终端面板位置 */
  terminalPosition: "bottom" | "right";
  /** 输入框发送快捷键 */
  sendShortcut: SendShortcut;
  /** 输入框显示当前任务上下文用量 */
  showContextUsage: boolean;
  /** 项目外任务默认目录（空 = 系统主目录） */
  defaultWorkspace: string;
  /** 宠物：内置 id 或 custom */
  petId: string;
  petVisible: boolean;
  /** 自定义宠物（emoji 或短文本） */
  petCustom: string;
  /** 语音输入：全局热键（Mod+Alt+V 写法）与触发方式 */
  voiceHotkey: string;
  voiceMode: "hold" | "toggle";
  /** 语音词典：识别结果里需要替换的专有名词 */
  voiceDictionary: string[];
  /** 最近录音（本地保留最近 20 条） */
  voiceRecent: VoiceRecording[];
}

export const DEFAULT_PREFS: DesktopPrefs = {
  theme: "system",
  accent: "ink",
  fontSize: "m",
  nickname: "",
  defaultIsolation: "worktree",
  autoCheckUpdate: true,
  cloudRelayUrl: "https://relay.hwxzi.top",
  language: "system",
  background: "",
  sidebarBackground: "",
  defaultFileOpener: "",
  terminalPosition: "bottom",
  sendShortcut: "enter",
  showContextUsage: false,
  defaultWorkspace: "",
  petId: "codex",
  petVisible: false,
  petCustom: "🐙",
  voiceHotkey: "Mod+Alt+V",
  voiceMode: "hold",
  voiceDictionary: [],
  voiceRecent: []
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

export function resolveLanguage(pref: LanguagePref): Language {
  return detectLanguage(pref);
}

export function applyPrefs(prefs: DesktopPrefs) {
  const root = document.documentElement;
  root.dataset.theme = resolveTheme(prefs.theme);
  root.dataset.accent = prefs.accent;
  root.dataset.fontsize = prefs.fontSize;
  setLanguage(resolveLanguage(prefs.language));
  // 自定义背景色：空串表示交回主题变量
  if (prefs.background) root.style.setProperty("--bg-main", prefs.background);
  else root.style.removeProperty("--bg-main");
  if (prefs.sidebarBackground) root.style.setProperty("--bg-sidebar", prefs.sidebarBackground);
  else root.style.removeProperty("--bg-sidebar");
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
