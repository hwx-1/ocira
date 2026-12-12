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
  accentColor: string;
  foreground: string;
  uiFontFamily: string;
  codeFontFamily: string;
  uiFontSize: number | null;
  codeFontSize: number | null;
  themeContrast: number | null;
  sidebarTranslucent: boolean;
  pointerCursors: boolean;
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
  showSuggestedPrompts: boolean;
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
  accentColor: "",
  foreground: "",
  uiFontFamily: "",
  codeFontFamily: "",
  uiFontSize: null,
  codeFontSize: null,
  themeContrast: null,
  sidebarTranslucent: false,
  pointerCursors: true,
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
  showSuggestedPrompts: true,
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
export const DEFAULT_CODE_FONT = 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace';
export const DEFAULT_UI_FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, "PingFang SC", "Segoe UI", sans-serif';
const LEGACY_ZOOM = { s: 0.92, m: 1, l: 1.1 };
const THEME_KEYS = [
  "theme", "accent", "fontSize", "background", "sidebarBackground", "foreground", "accentColor",
  "uiFontFamily", "codeFontFamily", "uiFontSize", "codeFontSize", "themeContrast", "sidebarTranslucent", "pointerCursors"
] as const;
type ThemePreferences = Pick<DesktopPrefs, (typeof THEME_KEYS)[number]>;

export function themePreferences(prefs: DesktopPrefs): ThemePreferences {
  return Object.fromEntries(THEME_KEYS.map((key) => [key, prefs[key]])) as ThemePreferences;
}

export function parseHexColor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const color = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(color) || !color) return color;
  if (/^#[0-9a-f]{3}$/.test(color)) return "#" + [...color.slice(1)].map((digit) => digit.repeat(2)).join("");
  return undefined;
}

export function parseFontFamily(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const fonts = value.trim();
  return /^[\p{L}\p{N} .,_'"-]{0,140}$/u.test(fonts) ? fonts : undefined;
}

export function parseThemeFile(value: unknown): Partial<ThemePreferences> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const input = value as Record<string, unknown>;
  const patch: Partial<ThemePreferences> = {};
  if (input.theme === "system" || input.theme === "light" || input.theme === "dark") patch.theme = input.theme;
  if (input.accent === "ink" || input.accent === "blue" || input.accent === "green" || input.accent === "purple") patch.accent = input.accent;
  if (input.fontSize === "s" || input.fontSize === "m" || input.fontSize === "l") patch.fontSize = input.fontSize;
  for (const key of ["accentColor", "background", "sidebarBackground", "foreground"] as const) {
    const parsed = parseHexColor(input[key]);
    if (parsed !== undefined) patch[key] = parsed;
  }
  for (const key of ["uiFontFamily", "codeFontFamily"] as const) {
    const parsed = parseFontFamily(input[key]);
    if (parsed !== undefined) patch[key] = parsed;
  }
  for (const key of ["uiFontSize", "codeFontSize", "themeContrast"] as const) {
    const number = input[key];
    const [min, max] = key === "themeContrast" ? [0, 100] : fontSizeRange;
    if (number === null || (typeof number === "number" && Number.isInteger(number) && number >= min && number <= max)) patch[key] = number;
  }
  for (const key of ["sidebarTranslucent", "pointerCursors"] as const) {
    if (typeof input[key] === "boolean") patch[key] = input[key];
  }
  return patch;
}

export const fontSizeRange = [10, 26] as const;

function uiZoom(prefs: DesktopPrefs) {
  return prefs.uiFontSize ? prefs.uiFontSize / 13 : LEGACY_ZOOM[prefs.fontSize] ?? 1;
}

export function displayUiFontSize(prefs: DesktopPrefs): number {
  return Math.round(13 * uiZoom(prefs));
}

export function codeTypography(prefs: DesktopPrefs, defaultSize = 13) {
  const family = parseFontFamily(prefs.codeFontFamily);
  return {
    fontFamily: family ? `${family}, ${DEFAULT_CODE_FONT}` : DEFAULT_CODE_FONT,
    fontSize: prefs.codeFontSize ? prefs.codeFontSize / uiZoom(prefs) : defaultSize
  };
}

function readableAccentText(hex: string): string {
  const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  const luminance = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  return luminance > 0.179 ? "#000000" : "#ffffff";
}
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
  root.dataset.pointerCursors = String(prefs.pointerCursors);
  root.dataset.translucentSidebar = String(prefs.sidebarTranslucent);
  setLanguage(resolveLanguage(prefs.language));
  const accentColor = parseHexColor(prefs.accentColor);
  const uiFont = parseFontFamily(prefs.uiFontFamily);
  const code = codeTypography(prefs);
  const contrast = prefs.themeContrast ?? 50;
  const foreground = parseHexColor(prefs.foreground);
  const style: Record<string, string | undefined> = {
    "--ui-zoom": String(uiZoom(prefs)),
    "--font-ui": uiFont ? `${uiFont}, ${DEFAULT_UI_FONT}` : undefined,
    "--font-mono": code.fontFamily,
    "--code-font-size": prefs.codeFontSize ? `${code.fontSize}px` : undefined,
    "--bg-main": prefs.background,
    "--sidebar-base": prefs.sidebarBackground,
    "--text-primary": foreground,
    "--text-secondary": foreground || prefs.themeContrast != null
      ? `color-mix(in srgb, var(--text-primary) ${60 + contrast * 0.26}%, var(--bg-main))`
      : undefined,
    "--text-tertiary": foreground || prefs.themeContrast != null
      ? `color-mix(in srgb, var(--text-primary) ${42 + contrast * 0.30}%, var(--bg-main))`
      : undefined,
    "--accent": accentColor,
    "--accent-contrast": accentColor ? readableAccentText(accentColor) : undefined,
    "--border": prefs.themeContrast != null ? `color-mix(in srgb, var(--text-primary) ${9 + contrast * 0.18}%, var(--bg-main))` : undefined,
    "--border-strong": prefs.themeContrast != null ? `color-mix(in srgb, var(--text-primary) ${14 + contrast * 0.22}%, var(--bg-main))` : undefined
  };
  for (const [name, value] of Object.entries(style)) {
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  }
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
