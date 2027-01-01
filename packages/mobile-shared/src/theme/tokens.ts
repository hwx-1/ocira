/** Ocira mobile: monochrome ink theme with a persimmon dot. Keep feedback colors distinct from actions. */
import type { ViewStyle } from "react-native";
export { monoFont } from "@/theme/mono-font";

export type ThemeMode = "light" | "dark";

export interface Theme {
  mode: ThemeMode;
  monochrome?: boolean;
  bg: string;
  bgSidebar: string;
  bgSubtle: string;
  bgBubble: string;
  bgHover: string;
  bgActive: string;
  /** 浮层底色：底部抽屉、悬浮待审批卡片 */
  bgElevated: string;
  /** 顶部和底部导航底色 */
  bgGlass: string;
  /** 终端与代码块深色表面 */
  terminal: string;
  terminalHeader: string;
  terminalText: string;
  /** 用户消息气泡 */
  userBubble: string;
  userBubbleBorder: string;
  userBubbleText: string;
  /** 深度思考与过程高亮 */
  thinkingAccent: string;
  thinkingBg: string;
  /** 主色的弱化底色：选中态、图标容器 */
  accentSoft: string;
  coral: string;
  sun: string;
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
  coral: "#FF684B",
  sun: "#FFCD56",
  bg: "#FFFFFF",
  bgSidebar: "#FAFAFA",
  bgSubtle: "#F4F4F5",
  bgBubble: "#F4F4F5",
  bgHover: "#EFEFF0",
  bgActive: "#E8E8EA",
  bgElevated: "#FFFFFF",
  bgGlass: "#FFFFFF",
  terminal: "#0A0A0A",
  terminalHeader: "#1A1A1A",
  terminalText: "#FAFAFA",
  userBubble: "#18181B",
  userBubbleBorder: "#18181B",
  userBubbleText: "#FFFFFF",
  thinkingAccent: "#52525B",
  thinkingBg: "#F4F4F5",
  accentSoft: "#F0F0F1",
  overlay: "rgba(0,0,0,0.4)",
  text: "#111111",
  textSecondary: "#52525B",
  textTertiary: "#71717A",
  border: "#E4E4E7",
  borderStrong: "#D4D4D8",
  accent: "#111111",
  accentContrast: "#FFFFFF",
  green: "#08765E",
  greenBg: "#DEF7EF",
  red: "#BE342B",
  redBg: "#FFEFEC",
  amber: "#935200",
  amberBg: "#FFF2D8",
  amberBorder: "rgba(180,83,9,0.26)",
  blue: "#3957BB",
  blueBg: "#EAF0FF"
};

export const darkTheme: Theme = {
  mode: "dark",
  coral: "#FF846C",
  sun: "#FFCE65",
  bg: "#000000",
  bgSidebar: "#0A0A0A",
  bgSubtle: "#141414",
  bgBubble: "#1A1A1A",
  bgHover: "#222222",
  bgActive: "#2A2A2A",
  bgElevated: "#111111",
  bgGlass: "#000000",
  terminal: "#000000",
  terminalHeader: "#141414",
  terminalText: "#FAFAFA",
  userBubble: "#F5F5F5",
  userBubbleBorder: "#F5F5F5",
  userBubbleText: "#0A0A0A",
  thinkingAccent: "#D4D4D8",
  thinkingBg: "#1F1F1F",
  accentSoft: "#1F1F1F",
  overlay: "rgba(0,0,0,0.7)",
  text: "#FAFAFA",
  textSecondary: "#B4B4BD",
  textTertiary: "#8A8A93",
  border: "#262626",
  borderStrong: "#3F3F46",
  accent: "#FAFAFA",
  accentContrast: "#0A0A0A",
  green: "#68E0BD",
  greenBg: "#153C38",
  red: "#FF958D",
  redBg: "#47282F",
  amber: "#FFCB72",
  amberBg: "#3F3024",
  amberBorder: "rgba(245,158,11,0.34)",
  blue: "#ACC4FF",
  blueBg: "#253455"
};

export const radius = {
  xs: 6,
  s: 10,
  m: 14,
  l: 20,
  xl: 26,
  pill: 999
} as const;

export const spacing = {
  xs: 4,
  s: 8,
  m: 12,
  l: 16,
  xl: 26,
  xxl: 32
} as const;

/** 字阶：大标题 / 标题 / 小标题 / 正文 / 次要 / 脚注 / 说明 */
export const typeScale = {
  largeTitle: { fontSize: 30, lineHeight: 39, fontWeight: "700" },
  title: { fontSize: 22, lineHeight: 29, fontWeight: "700" },
  headline: { fontSize: 17, lineHeight: 24, fontWeight: "600" },
  body: { fontSize: 16, lineHeight: 24, fontWeight: "400" },
  callout: { fontSize: 14, lineHeight: 20, fontWeight: "400" },
  footnote: { fontSize: 13, lineHeight: 18, fontWeight: "400" },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: "500" }
} as const;

/** 动效时长（毫秒）与按下缩放比例 */
export const motion = {
  fast: 150,
  base: 230,
  slow: 320
} as const;

export const pressScale = {
  subtle: 0.985,
  normal: 0.977,
  strong: 0.953
} as const;

export type ShadowLevel = "none" | "card" | "floating";

/** 阴影：浅色用极淡中性投影做层级，深色增强浮层悬浮边界 */
export function shadow(level: ShadowLevel, theme: Theme): ViewStyle {
  if (theme.monochrome || level === "none") return {};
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
