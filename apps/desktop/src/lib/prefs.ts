/**
 * 桌面端个性化偏好：localStorage 持久化 + 立即生效。
 * 主题与字体通过 <html> 上的 CSS 变量即时生效，语言走 lib/i18n。
 * 这里只放「本机设备级」偏好；影响引擎行为的项在引擎设置（settings.* RPC）里。
 */

import { detectLanguage, setLanguage, type Language } from "./i18n";
import { applyWindowChrome } from "./window-chrome";

export type ThemePref = "system" | "light" | "dark";
export type ThemeMode = Exclude<ThemePref, "system">;
export type AccentPref = "ink" | "blue" | "green" | "purple";
export type FontSizePref = "s" | "m" | "l";
export type LanguagePref = "system" | "zh" | "en";
export type SendShortcut = "enter" | "modEnterMultiline" | "modEnter";

export interface VoiceRecording {
  text: string;
  at: number;
}

interface ThemePalette {
  accent: AccentPref;
  accentColor: string;
  background: string;
  sidebarBackground: string;
  foreground: string;
  uiFontFamily: string;
  codeFontFamily: string;
  themeContrast: number | null;
  sidebarTranslucent: boolean;
}

export interface DesktopPrefs extends ThemePalette {
  theme: ThemePref;
  fontSize: FontSizePref;
  lightPalette: Partial<ThemePalette>;
  darkPalette: Partial<ThemePalette>;
  uiFontSize: number | null;
  codeFontSize: number | null;
  pointerCursors: boolean;
  nickname: string;
  defaultIsolation: "local" | "worktree";
  autoCheckUpdate: boolean;
  cloudRelayUrl: string;
  /** 界面语言（只覆盖设置页与主框架） */
  language: LanguagePref;
  /** 文件默认打开方式（外部应用名或路径，空 = 系统默认） */
  defaultFileOpener: string;
  /** 默认终端面板位置 */
  terminalPosition: "bottom" | "right";
  /** 输入框发送快捷键 */
  sendShortcut: SendShortcut;
  /** 输入框显示当前任务上下文用量 */
  showContextUsage: boolean;
  reduceMotion: boolean;
  showSuggestedPrompts: boolean;
  /** 项目外任务默认目录（空 = 独立任务目录） */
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
  /** 上次使用的对话模型（新会话默认沿用；空 = 自动路由） */
  lastChatModelId: string;
  /** 上次使用的任务模型（新任务默认沿用；空 = 自动路由） */
  lastTaskModelId: string;
}

export const DEFAULT_PREFS: DesktopPrefs = {
  theme: "light",
  lightPalette: {},
  darkPalette: {},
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
  defaultIsolation: "local",
  autoCheckUpdate: true,
  cloudRelayUrl: "https://relay.hwxzi.top",
  language: "system",
  background: "",
  sidebarBackground: "",
  defaultFileOpener: "",
  terminalPosition: "bottom",
  sendShortcut: "enter",
  showContextUsage: false,
  reduceMotion: false,
  showSuggestedPrompts: true,
  defaultWorkspace: "",
  petId: "codex",
  petVisible: false,
  petCustom: "🐙",
  voiceHotkey: "Mod+Alt+V",
  voiceMode: "hold",
  voiceDictionary: [],
  voiceRecent: [],
  lastChatModelId: "",
  lastTaskModelId: ""
};

const KEY = "myagent.desktop.prefs";
export const DEFAULT_CODE_FONT = '"JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
export const DEFAULT_UI_FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, "PingFang SC", "Segoe UI", sans-serif';
const LEGACY_ZOOM = { s: 0.92, m: 1, l: 1.1 };
const PALETTE_KEYS = [
  "accent", "background", "sidebarBackground", "foreground", "accentColor", "uiFontFamily",
  "codeFontFamily", "themeContrast", "sidebarTranslucent"
] as const;
const THEME_KEYS = [
  ...PALETTE_KEYS, "theme", "fontSize", "lightPalette", "darkPalette", "uiFontSize", "codeFontSize", "pointerCursors"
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

export function parseBackgroundColor(value: unknown): string | undefined {
  const hex = parseHexColor(value);
  if (hex !== undefined) return hex;
  if (typeof value !== "string") return undefined;
  const color = value.trim();
  // Existing themes may use named colours and CSS colour functions as backgrounds.
  if (color.length <= 140 && !/\b(?:var|env|attr)\s*\(/i.test(color) && typeof CSS !== "undefined" && CSS.supports("color", color)) return color;
  return undefined;
}

export function parseFontFamily(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const fonts = value.trim();
  if (!fonts) return "";
  const fontName = /^[\p{L}\p{N}_-][\p{L}\p{N} ._+-]*$/u;
  const valid = fonts.length <= 240 && fonts.split(",").every((entry) => {
    const name = entry.trim();
    const quoted = (name.startsWith('"') && name.endsWith('"')) || (name.startsWith("'") && name.endsWith("'"));
    return fontName.test(quoted ? name.slice(1, -1).trim() : name);
  });
  return valid ? fonts : undefined;
}

function parseThemePalette(value: unknown): Partial<ThemePalette> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const input = value as Record<string, unknown>;
  const patch: Partial<ThemePalette> = {};
  if (input.accent === "ink" || input.accent === "blue" || input.accent === "green" || input.accent === "purple") patch.accent = input.accent;
  for (const key of ["accentColor", "background", "sidebarBackground", "foreground"] as const) {
    const parser = key === "background" || key === "sidebarBackground" ? parseBackgroundColor : parseHexColor;
    const parsed = parser(input[key]);
    if (parsed !== undefined) patch[key] = parsed;
  }
  for (const key of ["uiFontFamily", "codeFontFamily"] as const) {
    const parsed = parseFontFamily(input[key]);
    if (parsed !== undefined) patch[key] = parsed;
  }
  if (input.themeContrast === null || isNumberBetween(input.themeContrast, 0, 100)) patch.themeContrast = input.themeContrast;
  if (typeof input.sidebarTranslucent === "boolean") patch.sidebarTranslucent = input.sidebarTranslucent;
  return patch;
}

function isNumberBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function parseThemeFile(value: unknown): Partial<ThemePreferences> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const input = value as Record<string, unknown>;
  const patch: Partial<ThemePreferences> = parseThemePalette(input);
  // Legacy files stored one palette. Those values become the fallback for both modes.
  const hasLegacyPalette = PALETTE_KEYS.some((key) => key in patch);
  for (const key of ["lightPalette", "darkPalette"] as const) {
    const source = input[key];
    if (source && typeof source === "object" && !Array.isArray(source)) {
      const palette = parseThemePalette(source);
      if (Object.keys(source).length === 0 || Object.keys(palette).length > 0) patch[key] = palette;
    } else if (hasLegacyPalette) {
      patch[key] = {};
    }
  }
  if (input.theme === "system" || input.theme === "light" || input.theme === "dark") patch.theme = input.theme;
  if (input.fontSize === "s" || input.fontSize === "m" || input.fontSize === "l") {
    patch.fontSize = input.fontSize;
    if (input.uiFontSize === undefined) patch.uiFontSize = null;
  }
  for (const key of ["uiFontSize", "codeFontSize"] as const) {
    const number = input[key];
    if (number === null || isNumberBetween(number, ...fontSizeRange)) patch[key] = number;
  }
  if (typeof input.pointerCursors === "boolean") patch.pointerCursors = input.pointerCursors;
  return patch;
}

export const DEFAULT_UI_FONT_SIZE = 15;
export const DEFAULT_CODE_FONT_SIZE = 14;
export const fontSizeRange = [10, 26] as const;

export function themePalette(prefs: DesktopPrefs, mode = resolveTheme(prefs.theme)): ThemePalette {
  const override = mode === "light" ? prefs.lightPalette : prefs.darkPalette;
  const {
    accent, accentColor, background, sidebarBackground, foreground, uiFontFamily, codeFontFamily,
    themeContrast, sidebarTranslucent
  } = prefs;
  return {
    accent, accentColor, background, sidebarBackground, foreground, uiFontFamily, codeFontFamily,
    themeContrast, sidebarTranslucent, ...override
  };
}

export function uiZoom(prefs: DesktopPrefs): number {
  return prefs.uiFontSize ? prefs.uiFontSize / DEFAULT_UI_FONT_SIZE : LEGACY_ZOOM[prefs.fontSize] ?? 1;
}

export function displayUiFontSize(prefs: DesktopPrefs): number {
  return prefs.uiFontSize ?? Math.round(DEFAULT_UI_FONT_SIZE * (LEGACY_ZOOM[prefs.fontSize] ?? 1));
}

export function displayCodeFontSize(prefs: DesktopPrefs): number {
  return prefs.codeFontSize ?? DEFAULT_CODE_FONT_SIZE;
}

export function codeTypography(prefs: DesktopPrefs, defaultSize = DEFAULT_CODE_FONT_SIZE) {
  const family = parseFontFamily(themePalette(prefs).codeFontFamily);
  return {
    fontFamily: family ? `${family}, ${DEFAULT_CODE_FONT}` : DEFAULT_CODE_FONT,
    // Both default and explicit code sizes are screen pixels. The body applies zoom once.
    fontSize: (prefs.codeFontSize ?? defaultSize) / uiZoom(prefs)
  };
}

export function monacoTypography(prefs: DesktopPrefs) {
  const { fontFamily, fontSize: logicalSize } = codeTypography(prefs);
  // Monaco clamps fontSize to at least 6 CSS px. At large interface zoom the
  // smallest code sizes need the remaining scale applied to the host.
  const fontSize = Math.max(6, logicalSize);
  return { fontFamily, fontSize, hostZoom: logicalSize / fontSize };
}

function readableAccentText(hex: string): string {
  const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  const luminance = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  return luminance > 0.179 ? "#000000" : "#ffffff";
}
/** 与 Workspace 共用的默认隔离键：设置页修改后新会话立即沿用 */
export const ISOLATION_STORAGE_KEY = "myagent.desktop.isolation";

/** 记住上次使用模型的场景：对话（chat）与任务（task）各有独立模型池 */
export type LastModelScope = "chat" | "task";

const LAST_MODEL_KEYS: Record<LastModelScope, "lastChatModelId" | "lastTaskModelId"> = {
  chat: "lastChatModelId",
  task: "lastTaskModelId"
};

/** 读取上次使用过的模型 id：新对话 / 新任务默认沿用它，不必每次重新切换模型 */
export function loadLastModel(scope: LastModelScope): string {
  const value = loadPrefs()[LAST_MODEL_KEYS[scope]];
  return typeof value === "string" ? value : "";
}

/** 记住本次选用的模型（空字符串表示用户显式选择了自动路由） */
export function rememberLastModel(scope: LastModelScope, modelId: string) {
  const key = LAST_MODEL_KEYS[scope];
  const current = loadPrefs();
  const next = modelId ?? "";
  if ((current[key] ?? "") === next) return;
  // 只写盘，不广播：该值只在新建对话 / 新建任务时读取，避免无谓的全局重渲染
  savePrefs({ ...current, [key]: next });
}

// Session fallback covers unavailable storage and quota errors without
// repeatedly reverting changes or replacing another application's data.
let volatilePrefs: DesktopPrefs | undefined;

export function normalizeDesktopPrefs(raw: unknown): DesktopPrefs {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const normalized = { ...DEFAULT_PREFS, ...parseThemeFile(input) };
  const choice = <T extends string>(value: unknown, values: readonly T[], fallback: T): T =>
    values.includes(value as T) ? value as T : fallback;
  normalized.language = choice(input.language, ["system", "zh", "en"], DEFAULT_PREFS.language);
  normalized.defaultIsolation = choice(input.defaultIsolation, ["local", "worktree"], DEFAULT_PREFS.defaultIsolation);
  normalized.terminalPosition = choice(input.terminalPosition, ["bottom", "right"], DEFAULT_PREFS.terminalPosition);
  normalized.sendShortcut = choice(input.sendShortcut, ["enter", "modEnterMultiline", "modEnter"], DEFAULT_PREFS.sendShortcut);
  normalized.voiceMode = choice(input.voiceMode, ["hold", "toggle"], DEFAULT_PREFS.voiceMode);
  for (const key of ["autoCheckUpdate", "showContextUsage", "reduceMotion", "showSuggestedPrompts", "petVisible"] as const) {
    const value = input[key];
    if (typeof value === "boolean") normalized[key] = value;
  }
  for (const key of [
    "nickname", "cloudRelayUrl", "defaultFileOpener", "defaultWorkspace", "petId", "petCustom",
    "voiceHotkey", "lastChatModelId", "lastTaskModelId"
  ] as const) {
    const value = input[key];
    if (typeof value === "string") normalized[key] = value;
  }
  if (Array.isArray(input.voiceDictionary)) {
    normalized.voiceDictionary = input.voiceDictionary.filter((entry): entry is string => typeof entry === "string");
  }
  if (Array.isArray(input.voiceRecent)) {
    normalized.voiceRecent = input.voiceRecent.filter((entry): entry is VoiceRecording => entry != null
      && typeof entry === "object" && typeof entry.text === "string" && Number.isFinite(entry.at)).slice(0, 20);
  }
  return normalized;
}

export function loadPrefs(): DesktopPrefs {
  if (volatilePrefs) return volatilePrefs;
  try {
    const raw = localStorage.getItem(KEY);
    return normalizeDesktopPrefs(raw ? JSON.parse(raw) : undefined);
  } catch {
    return normalizeDesktopPrefs(undefined);
  }
}

export function savePrefs(prefs: DesktopPrefs, requirePersistence = false) {
  const next = normalizeDesktopPrefs(prefs);
  const previous = loadPrefs();
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
    volatilePrefs = undefined;
  } catch {
    if (requirePersistence) return false;
    volatilePrefs = next;
  }
  // Preserve the user's current task override on unrelated preference updates.
  if (previous.defaultIsolation !== next.defaultIsolation) {
    try {
      localStorage.setItem(ISOLATION_STORAGE_KEY, next.defaultIsolation);
    } catch { /* Preferences still take effect for this session. */ }
  }
  return volatilePrefs === undefined;
}

export function resolveTheme(theme: ThemePref): ThemeMode {
  if (theme !== "system") return theme;
  return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function resolveLanguage(pref: LanguagePref): Language {
  return detectLanguage(pref);
}

export function applyPrefs(prefs: DesktopPrefs) {
  const root = document.documentElement;
  const mode = resolveTheme(prefs.theme);
  const palette = themePalette(prefs, mode);
  root.dataset.theme = mode;
  root.dataset.reduceMotion = String(prefs.reduceMotion);
  root.dataset.accent = palette.accent;
  root.dataset.pointerCursors = String(prefs.pointerCursors);
  root.dataset.translucentSidebar = String(palette.sidebarTranslucent);
  setLanguage(resolveLanguage(prefs.language));
  const accentColor = parseHexColor(palette.accentColor);
  const uiFont = parseFontFamily(palette.uiFontFamily);
  const code = codeTypography(prefs);
  const contrast = palette.themeContrast ?? 50;
  const foreground = parseHexColor(palette.foreground);
  const style: Record<string, string | undefined> = {
    "--ui-zoom": String(uiZoom(prefs)),
    "--font-ui": uiFont ? `${uiFont}, ${DEFAULT_UI_FONT}` : undefined,
    "--font-mono": code.fontFamily,
    "--code-font-size": `${code.fontSize}px`,
    "--bg-main": palette.background,
    "--sidebar-base": palette.sidebarBackground,
    "--text-primary": foreground,
    "--text-secondary": foreground || palette.themeContrast != null
      ? `color-mix(in srgb, var(--text-primary) ${60 + contrast * 0.26}%, var(--bg-main))`
      : undefined,
    "--text-tertiary": foreground || palette.themeContrast != null
      ? `color-mix(in srgb, var(--text-primary) ${42 + contrast * 0.30}%, var(--bg-main))`
      : undefined,
    "--accent": accentColor,
    "--accent-contrast": accentColor ? readableAccentText(accentColor) : undefined,
    "--border": palette.themeContrast != null ? `color-mix(in srgb, var(--text-primary) ${9 + contrast * 0.18}%, var(--bg-main))` : undefined,
    "--border-strong": palette.themeContrast != null ? `color-mix(in srgb, var(--text-primary) ${14 + contrast * 0.22}%, var(--bg-main))` : undefined
  };
  for (const [name, value] of Object.entries(style)) {
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  }
  // 原生窗口外框（macOS 红绿灯 / 标题栏）跟主题统一：顶部不再是一条系统浅色条
  applyWindowChrome({ background: palette.background });
}

/** 跟随系统主题时监听系统切换；返回取消订阅函数 */
export function watchSystemTheme(getPrefs: () => DesktopPrefs): () => void {
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const onChange = () => {
    const prefs = getPrefs();
    if (prefs.theme === "system") {
      applyPrefs(prefs);
      notifyPrefsChanged();
    }
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== KEY) return;
    applyPrefs(getPrefs());
    notifyPrefsChanged();
  };
  window.addEventListener("storage", onStorage);
  if (typeof mq.addEventListener === "function") mq.addEventListener("change", onChange);
  else mq.addListener?.(onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    if (typeof mq.removeEventListener === "function") mq.removeEventListener("change", onChange);
    else mq.removeListener?.(onChange);
  };
}

/** 设置页修改后广播：侧栏昵称 / 默认隔离等跨组件即时刷新 */
export function notifyPrefsChanged() {
  window.dispatchEvent(new CustomEvent("myagent:prefs-changed"));
}
