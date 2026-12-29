import type { Theme } from "@shared/src/theme/tokens";

// Interface actions use neutral ink. Keep illustration colors separate from control backgrounds.
function palette(dark: boolean): Theme {
  const bg = dark ? "#000000" : "#FFFFFF";
  const ink = dark ? "#FFFFFF" : "#000000";
  const soft = dark ? "#1C1C1C" : "#F4F4F4";
  const hover = dark ? "#282828" : "#EBEBEB";
  const secondary = dark ? "#BDBDBD" : "#555555";
  const border = dark ? "#303030" : "#E6E6E6";
  return {
    mode: dark ? "dark" : "light", monochrome: true,
    bg, bgGlass: bg, bgSidebar: bg, bgBubble: soft, bgSubtle: soft, bgHover: hover,
    bgElevated: dark ? "#141414" : bg, bgActive: hover,
    text: ink, textSecondary: secondary, textTertiary: dark ? "#999999" : "#707070",
    border, borderStrong: dark ? "#494949" : "#CECECE",
    accent: ink, accentContrast: bg, accentSoft: soft, coral: "#FF684B", sun: "#FFCD56",
    green: ink, greenBg: soft, blue: ink, blueBg: soft, amber: ink, amberBg: soft, amberBorder: border,
    red: dark ? "#FF8880" : "#B3261E", redBg: dark ? "#321A19" : "#FFF3F2",
    thinkingAccent: secondary, thinkingBg: soft, userBubble: soft, userBubbleText: ink, userBubbleBorder: soft,
    terminal: "#111111", terminalHeader: "#202020", terminalText: "#F7F7F7",
    overlay: dark ? "rgba(0,0,0,0.72)" : "rgba(0,0,0,0.32)"
  };
}

export const day = palette(false);
export const night = palette(true);
