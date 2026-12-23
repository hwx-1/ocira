/**
 * Codex 设计令牌（与桌面端 styles/codex.css 逐项对齐），全部走语义色，浅色 / 深色各一套。
 * 移动端在其上补充 iOS 质感所需的冷调碳墨层级、阴影、字阶与动效参数。
 */
import type { ViewStyle } from "react-native";
export { monoFont } from "./mono-font";

export type ThemeMode = "light" | "dark";

export interface Theme {
  mode: ThemeMode;
  bg: string;
  bgSidebar: string;
  bgSubtle: string;
  bgBubble: string;
  bgHover: string;
  bgActive: string;
  /** 浮层底色：底部抽屉、悬浮待审批卡片 */
  bgElevated: string;
  /** 顶部/底部半透明导航底色 */
  bgGlass: string;
  /** 终端与代码块深色表面 */
  terminal: string;
  terminalHeader: string;
  terminalText: string;
  /** 用户消息气泡（冷灰冰蓝微染底配高对比墨色字） */
  userBubble: string;
  userBubbleBorder: string;
  userBubbleText: string;
  /** 深度思考与过程高亮 */
  thinkingAccent: string;
  thinkingBg: string;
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
  bgSidebar: "#f7f7f8",
  bgSubtle: "#f4f5f7",
  bgBubble: "#f1f2f5",
  bgHover: "#eceef2",
  bgActive: "#e6e8ee",
  bgElevated: "#ffffff",
  bgGlass: "rgba(255,255,255,0.92)",
  terminal: "#0b0d10",
  terminalHeader: "#13161c",
  terminalText: "#e6edf3",
  userBubble: "#eef2f8",
  userBubbleBorder: "rgba(15,23,42,0.06)",
  userBubbleText: "#0f1115",
  thinkingAccent: "#6366f1",
  thinkingBg: "#f5f6fc",
  accentSoft: "#f4f5f7",
  overlay: "rgba(15,23,42,0.34)",
  text: "#0f1115",
  textSecondary: "#555c68",
  textTertiary: "#8c93a0",
  border: "rgba(15,23,42,0.08)",
  borderStrong: "rgba(15,23,42,0.15)",
  accent: "#0f1115",
  accentContrast: "#ffffff",
  green: "#10a37f",
  greenBg: "#e9f7f2",
  red: "#d92d20",
  redBg: "#fdf0ef",
  amber: "#b45309",
  amberBg: "#fef6e6",
  amberBorder: "rgba(180,83,9,0.26)",
  blue: "#2563eb",
  blueBg: "#edf4ff"
};

export const darkTheme: Theme = {
  mode: "dark",
  bg: "#0e0f12",
  bgSidebar: "#0a0b0e",
  bgSubtle: "#16181d",
  bgBubble: "#1d2028",
  bgHover: "#22252d",
  bgActive: "#2a2e38",
  bgElevated: "#1c1f26",
  bgGlass: "rgba(14,15,18,0.92)",
  terminal: "#08090b",
  terminalHeader: "#111318",
  terminalText: "#e6edf3",
  userBubble: "#1e2430",
  userBubbleBorder: "rgba(255,255,255,0.08)",
  userBubbleText: "#f2f4f8",
  thinkingAccent: "#818cf8",
  thinkingBg: "#171924",
  accentSoft: "#1d2028",
  overlay: "rgba(0,0,0,0.62)",
  text: "#f2f4f8",
  textSecondary: "#9ca3af",
  textTertiary: "#6b7280",
  border: "rgba(255,255,255,0.08)",
  borderStrong: "rgba(255,255,255,0.16)",
  accent: "#f2f4f8",
  accentContrast: "#0e0f12",
  green: "#34d399",
  greenBg: "rgba(16,163,127,0.16)",
  red: "#f87171",
  redBg: "rgba(239,68,68,0.16)",
  amber: "#f59e0b",
  amberBg: "rgba(245,158,11,0.15)",
  amberBorder: "rgba(245,158,11,0.34)",
  blue: "#60a5fa",
  blueBg: "rgba(59,130,246,0.16)"
};

export const radius = {
  xs: 6,
  s: 10,
  m: 14,
  l: 18,
  xl: 24,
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
  largeTitle: { fontSize: 28, lineHeight: 34, fontWeight: "700" },
  title: { fontSize: 21, lineHeight: 27, fontWeight: "700" },
  headline: { fontSize: 16.5, lineHeight: 22, fontWeight: "600" },
  body: { fontSize: 15, lineHeight: 22, fontWeight: "400" },
  callout: { fontSize: 14, lineHeight: 20, fontWeight: "400" },
  footnote: { fontSize: 13, lineHeight: 18, fontWeight: "400" },
  caption: { fontSize: 11.5, lineHeight: 15, fontWeight: "500" }
} as const;

/** 动效时长（毫秒）与按下缩放比例 */
export const motion = {
  fast: 150,
  base: 230,
  slow: 320
} as const;

export const pressScale = {
  subtle: 0.985,
  normal: 0.965,
  strong: 0.93
} as const;

export type ShadowLevel = "none" | "card" | "floating";

/** 阴影：浅色用极淡冷调投影做层级，深色增强浮层悬浮边界 */
export function shadow(level: ShadowLevel, theme: Theme): ViewStyle {
  if (level === "none") return {};
  const dark = theme.mode === "dark";
  if (level === "card") {
    return {
      shadowColor: "#000000",
      shadowOpacity: dark ? 0.34 : 0.06,
      shadowRadius: 14,
      shadowOffset: { width: 0, height: 4 },
      elevation: 2
    };
  }
  return {
    shadowColor: "#000000",
    shadowOpacity: dark ? 0.52 : 0.12,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 10
  };
}
