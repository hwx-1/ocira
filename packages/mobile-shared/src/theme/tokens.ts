/** Ocira mobile: ink, iris and a persimmon dot. Keep feedback colors distinct from actions. */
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
  bg: "#FCFCFF",
  bgSidebar: "#F7F7FF",
  bgSubtle: "#F1F2FA",
  bgBubble: "#EFF0FA",
  bgHover: "#E8EBF8",
  bgActive: "#E6E7F5",
  bgElevated: "#FFFFFF",
  bgGlass: "#FCFCFF",
  terminal: "#17192D",
  terminalHeader: "#252842",
  terminalText: "#F1F3FF",
  userBubble: "#E8E8FF",
  userBubbleBorder: "#E8E8FF",
  userBubbleText: "#22234F",
  thinkingAccent: "#6550C0",
  thinkingBg: "#F2EFFF",
  accentSoft: "#EDEEFF",
  overlay: "rgba(22,22,49,0.38)",
  text: "#1B1D36",
  textSecondary: "#535670",
  textTertiary: "#696E87",
  border: "#E5E6F1",
  borderStrong: "#D1D3E6",
  accent: "#4D48D9",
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
  bg: "#131421",
  bgSidebar: "#191B2C",
  bgSubtle: "#202234",
  bgBubble: "#282B42",
  bgHover: "#30344D",
  bgActive: "#373955",
  bgElevated: "#1E2032",
  bgGlass: "#131421",
  terminal: "#0D0F1D",
  terminalHeader: "#20233C",
  terminalText: "#F1F3FF",
  userBubble: "#333560",
  userBubbleBorder: "#333560",
  userBubbleText: "#F4F3FF",
  thinkingAccent: "#C2AEFF",
  thinkingBg: "#2F274C",
  accentSoft: "#303259",
  overlay: "rgba(5,6,18,0.68)",
  text: "#F6F6FF",
  textSecondary: "#C0C3DA",
  textTertiary: "#A0A4C1",
  border: "#30334B",
  borderStrong: "#454A67",
  accent: "#B5B6FF",
  accentContrast: "#161738",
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

/** 阴影：浅色用极淡冷调投影做层级，深色增强浮层悬浮边界 */
export function shadow(level: ShadowLevel, theme: Theme): ViewStyle {
  if (theme.monochrome || level === "none") return {};
  const dark = theme.mode === "dark";
  if (level === "card") {
    return {
      shadowColor: dark ? "#000000" : "#2D306C",
      shadowOpacity: dark ? 0.34 : 0.06,
      shadowRadius: 14,
      shadowOffset: { width: 0, height: 4 },
      elevation: 2
    };
  }
  return {
    shadowColor: dark ? "#000000" : "#2D306C",
    shadowOpacity: dark ? 0.52 : 0.12,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 10
  };
}
