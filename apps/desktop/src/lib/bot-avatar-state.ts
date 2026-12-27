import type { GroupMemberState, WorkerState } from "./workspace-types";

/** 工作状态只影响头像边框，角色原画始终保持静止。 */
export type BotVisualState = "idle" | "working" | "waiting" | "done" | "error";

export const BOT_VISUAL_STATE_LABEL: Record<BotVisualState, { zh: string; en: string }> = {
  idle: { zh: "空闲", en: "Idle" },
  working: { zh: "工作中", en: "Working" },
  waiting: { zh: "等待中", en: "Waiting" },
  done: { zh: "已完成", en: "Done" },
  error: { zh: "出错", en: "Error" }
};

/** 运行时状态（群成员 / Worker / Bot 自动化运行）→ 头像可见状态 */
const RUNTIME_STATE_MAP: Record<GroupMemberState | WorkerState | "waiting_approval", BotVisualState> = {
  idle: "idle",
  queued: "waiting",
  running: "working",
  awaiting_approval: "waiting",
  // BotRunStatus 用的是 waiting_approval，与群成员的 awaiting_approval 同义
  waiting_approval: "waiting",
  waiting_input: "waiting",
  completed: "done",
  failed: "error",
  cancelled: "idle",
  interrupted: "idle",
  released: "idle"
};

/**
 * 把手头的运行时状态字符串翻译成头像状态。
 * 未知值一律退回 idle（宁可不动，也不要在看不出来的状态上乱动）。
 * 入参刻意放宽成 string：群成员状态、Worker 状态、Bot 运行状态三套词表都从这里过。
 */
export function botVisualStateFromRuntime(state?: string | null): BotVisualState {
  if (!state) return "idle";
  const key = state as keyof typeof RUNTIME_STATE_MAP;
  return RUNTIME_STATE_MAP[key] ?? "idle";
}

/**
 * 动效最小尺寸门槛（px）：xs=20 / sm=24 一律静态。
 * 这么小的格子里动图既看不清，又会把相邻元素的比例衬得发虚。
 */
export const BOT_AVATAR_MOTION_MIN_PX = 32;

/** 同屏允许同时播放动效的头像数量上限，超出的由视图侧传 animated={false} 保留静态边框 */
export const BOT_AVATAR_MOTION_BUDGET = 4;

/**
 * 是否播放动效：尺寸门槛 + 列表预算，两条都满足才动。
 * 系统级「减少动态效果」不在这里判断——那由 CSS 的 prefers-reduced-motion 直接兜住，
 * 这样即使用户中途改系统设置也不需要重渲染。
 */
export function shouldAnimateBotAvatar(options: {
  state?: BotVisualState;
  sizePx: number;
  animated?: boolean;
}): boolean {
  if (!options.state || options.state === "idle" || options.animated === false) return false;
  // 尺寸未知或非法时按最小尺寸处理：宁可不动
  if (!Number.isFinite(options.sizePx) || options.sizePx < BOT_AVATAR_MOTION_MIN_PX) return false;
  return true;
}

/** 同一角色保持稳定的相位，避免列表中的状态边框同步闪烁。 */
export function botAvatarMotionDelayMs(seed?: string | null): number {
  const key = (seed ?? "").trim();
  if (!key) return 0;
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) % 100_003;
  }
  return -(hash % 1400);
}
