/**
 * 底部面板（Sheet）在键盘弹出时的位置计算。
 *
 * Sheet 渲染在 RN 的 Modal 里，Modal 是一层独立窗口：iOS 上键盘会直接盖住面板，
 * 面板不会自己跟随键盘上移，需要按键盘高度把整块面板顶上去。
 * Android 的 Modal 窗口已由 RN 设置 SOFT_INPUT_ADJUST_RESIZE（窗口随键盘收缩），
 * 因此只有在窗口没有随之收缩时才需要额外补偿，避免重复上移。
 */
import { spacing } from "../theme/tokens";

export interface SheetKeyboardParams {
  platform: string;
  /** 键盘高度（含底部安全区），未弹出时为 0 */
  keyboardHeight: number;
  /** 当前可视窗口高度 */
  windowHeight: number;
  /** 键盘未弹出时的窗口高度基线 */
  baselineWindowHeight: number;
  /** 底部安全区（home indicator）高度 */
  insetsBottom: number;
}

export interface SheetKeyboardLayout {
  /** 面板需要整体上移的距离 */
  lift: number;
  /** 面板底部内边距 */
  paddingBottom: number;
  /** 面板最大高度 */
  maxHeight: number;
}

const SHEET_MAX_HEIGHT_RATIO = 0.78;
/** 面板顶部与屏幕顶部保留的最小间隙 */
const SHEET_TOP_GAP = spacing.l;
const MIN_SHEET_HEIGHT = 240;

export function resolveSheetKeyboardLayout(params: SheetKeyboardParams): SheetKeyboardLayout {
  const { platform, keyboardHeight, windowHeight, baselineWindowHeight, insetsBottom } = params;
  const keyboardUp = keyboardHeight > 0;
  const availableWindow = Math.max(windowHeight, MIN_SHEET_HEIGHT);
  // Android 的 Modal 窗口随键盘收缩后，面板已经自然跟随，不需要再上移
  const windowShrank = baselineWindowHeight - availableWindow >= keyboardHeight * 0.5;
  const lift = !keyboardUp ? 0 : platform !== "android" || !windowShrank ? keyboardHeight : 0;

  if (lift > 0) {
    return {
      lift,
      // 键盘已盖住 home indicator 区域，只需留一点点间隙
      paddingBottom: spacing.m,
      maxHeight: Math.max(Math.round(availableWindow - lift - SHEET_TOP_GAP), MIN_SHEET_HEIGHT)
    };
  }

  return {
    lift: 0,
    paddingBottom: keyboardUp ? spacing.m : Math.max(insetsBottom, spacing.l),
    maxHeight: Math.max(Math.round(availableWindow * SHEET_MAX_HEIGHT_RATIO), MIN_SHEET_HEIGHT)
  };
}
