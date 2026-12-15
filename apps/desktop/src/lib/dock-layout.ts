export const DOCK_MIN_WIDTH = 320;
export const DOCK_DEFAULT_WIDTH = 440;
/** Layout properties expressed in client/CSS pixels (after UI zoom). */
const CHAT_MIN_WIDTH = 360;
const DIVIDER_WIDTH = 5;

export function normalizeDockWidth(width: number): number {
  return Number.isFinite(width) ? Math.min(2400, Math.max(DOCK_MIN_WIDTH, Math.round(width))) : DOCK_DEFAULT_WIDTH;
}

export function dockLayout(available: number, preferredWidth: number, maximized: boolean) {
  const maxWidth = Math.max(0, Math.floor(available - CHAT_MIN_WIDTH - DIVIDER_WIDTH));
  const narrow = maxWidth < DOCK_MIN_WIDTH;
  const focused = maximized || narrow;
  return {
    narrow,
    focused,
    width: focused ? Math.max(0, Math.floor(available)) : Math.min(normalizeDockWidth(preferredWidth), maxWidth),
    maxWidth
  };
}

export const TAB_STRIP_TIGHT_WIDTH = 160;
export const TAB_STRIP_MIN_WIDTH = 72;

export function normalizeTabStripLimit(limit: number | null | undefined): number | null {
  return typeof limit === "number" && Number.isFinite(limit)
    ? Math.min(2400, Math.max(TAB_STRIP_MIN_WIDTH, Math.round(limit))) : null;
}
