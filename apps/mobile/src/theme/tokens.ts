/**
 * Codex 设计令牌（与桌面端 styles/codex.css 逐项对齐），全部走语义色，浅色 / 深色各一套。
 * 移动端在其上补充 iOS 质感所需的层级、阴影、字阶与动效参数。
 */
import type { ViewStyle } from "react-native";

export type ThemeMode = "light" | "dark";

export interface Theme {
  mode: ThemeMode;
  bg: string;
  bgSidebar: string;
  bgSubtle: string;
  bgBubble: string;
  bgHover: string;
  bgActive: string;
  /** 浮层底色：底部抽屉、悬浮条 */
  bgElevated: string;
  /** 终端与代码块深色表面 */
  terminal: string;
  terminalText: string;
  /** 用户消息浅蓝气泡 */
  userBubble: string;
  userBubbleText: string;
  /** 主色的弱化底色：选中态、图标容器 */
  accentSoft: string;
  /** 模态遮罩 */
  overlay: string;
  text: string;
  textSecondary: string;
  textTertiary: string;
  border: string;
  borderStrong: string;
  accent: string;
  accentContrast: string;
  green: string;
  greenBg: string;
  red: string;
  redBg: string;
  amber: string;
  amberBg: string;
  amberBorder: string;
  blue: string;
  blueBg: string;
}

export const lightTheme: Theme = {
  mode: "light",
  bg: "#ffffff",
  bgSidebar: "#ffffff",
  bgSubtle: "#f4f4f4",
  bgBubble: "#f4f4f4",
  bgHover: "#ececec",
  bgActive: "#e8e8e8",
  bgElevated: "#ffffff",
  terminal: "#0d0d0d",
  terminalText: "#ececec",
  userBubble: "#e9f3fd",
  userBubbleText: "#1f5bb8",
  accentSoft: "#f4f4f4",
  overlay: "rgba(13,13,13,0.36)",
  text: "#0d0d0d",
  textSecondary: "#5d5d5d",
  textTertiary: "#8e8e8e",
  border: "#e5e5e5",
  borderStrong: "#d4d4d4",
  accent: "#0d0d0d",
  accentContrast: "#ffffff",
  green: "#10a37f",
  greenBg: "#e7f6f0",
  red: "#d92d20",
  redBg: "#fdecea",
  amber: "#b45309",
  amberBg: "#fef3e2",
  amberBorder: "#f2d5a7",
  blue: "#2f6fd0",
  blueBg: "#e9f3fd"
};

export const darkTheme: Theme = {
  mode: "dark",
  bg: "#212121",
  bgSidebar: "#171717",
  bgSubtle: "#2a2a2a",
  bgBubble: "#2f2f2f",
  bgHover: "#2f2f2f",
  bgActive: "#363636",
  bgElevated: "#2f2f2f",
  terminal: "#0d0d0d",
  terminalText: "#ececec",
  userBubble: "#2a3a4e",
  userBubbleText: "#dceaff",
  accentSoft: "#2f2f2f",
  overlay: "rgba(0,0,0,0.58)",
  text: "#ececec",
  textSecondary: "#b4b4b4",
  textTertiary: "#8e8e8e",
  border: "#3a3a3a",
  borderStrong: "#4a4a4a",
  accent: "#ececec",
  accentContrast: "#0d0d0d",
  green: "#34d399",
  greenBg: "#1e3a31",
  red: "#f0756b",
  redBg: "#3a2422",
  amber: "#e0a84a",
  amberBg: "#3a2f1a",
  amberBorder: "#5c461f",
  blue: "#7ab0f5",
  blueBg: "#2a3a4e"
};

export const radius = {
  xs: 6,
  s: 8,
  m: 12,
  l: 16,
  xl: 20,
  pill: 999
} as const;

export const spacing = {
  xs: 4,
  s: 8,
  m: 12,
  l: 16,
  xl: 24,
  xxl: 32
} as const;

/** 字阶：大标题 / 标题 / 小标题 / 正文 / 次要 / 脚注 / 说明 */
export const typeScale = {
  largeTitle: { fontSize: 30, lineHeight: 36, fontWeight: "700" },
  title: { fontSize: 22, lineHeight: 28, fontWeight: "700" },
  headline: { fontSize: 17, lineHeight: 22, fontWeight: "600" },
  body: { fontSize: 15, lineHeight: 22, fontWeight: "400" },
  callout: { fontSize: 14, lineHeight: 20, fontWeight: "400" },
  footnote: { fontSize: 13, lineHeight: 18, fontWeight: "400" },
  caption: { fontSize: 11, lineHeight: 15, fontWeight: "500" }
} as const;

/** 动效时长（毫秒）与按下缩放比例 */
export const motion = {
  fast: 140,
  base: 220,
  slow: 320
} as const;

export const pressScale = {
  subtle: 0.985,
  normal: 0.97,
  strong: 0.94
} as const;

export type ShadowLevel = "none" | "card" | "floating";

/** 阴影：浅色用极淡投影做层级，深色只保留边框感 */
export function shadow(level: ShadowLevel, theme: Theme): ViewStyle {
  if (level === "none") return {};
  const dark = theme.mode === "dark";
  if (level === "card") {
    return {
      shadowColor: "#000000",
      shadowOpacity: dark ? 0.3 : 0.05,
      shadowRadius: 14,
      shadowOffset: { width: 0, height: 4 },
      elevation: 2
    };
  }
  return {
    shadowColor: "#000000",
    shadowOpacity: dark ? 0.5 : 0.14,
    shadowRadius: 28,
    shadowOffset: { width: 0, height: 12 },
    elevation: 10
  };
}

/** 等宽字体栈：iOS 用 SF Mono / Menlo */
export const monoFont = "Menlo";
