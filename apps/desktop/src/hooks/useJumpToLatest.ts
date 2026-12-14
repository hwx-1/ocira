import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 「一键回到最新消息」滚动控制器（Codex 风格）：
 *
 * - 用户贴底时，新内容自动跟随滚动，不显示按钮；
 * - 用户主动上滑离开底部后不再强行拽回，改为累计「新消息」条数；
 * - 底部浮出按钮，点击平滑回到最新消息并重新贴底。
 */

/** 距底部多少像素以内视为「贴底」 */
export const JUMP_TO_LATEST_THRESHOLD = 80;

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** 是否已滚动到底部（容差内的都算贴底） */
export function isNearBottom(
  metrics: ScrollMetrics,
  threshold: number = JUMP_TO_LATEST_THRESHOLD
): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= threshold;
}

/** 离开底部之后累计的新增条数（不会为负，也不允许小数） */
export function unreadDelta(count: number, baseline: number): number {
  const delta = Math.floor(count) - Math.floor(baseline);
  return delta > 0 ? delta : 0;
}

export interface UseJumpToLatestOptions {
  /** 滚动容器 */
  ref: React.RefObject<HTMLElement | null>;
  /** 内容条数（消息数 / 时间线条目数）：贴底时自动跟随，离开底部后用于统计新增条数 */
  count: number;
  /** 内容在持续增长（流式输出 / 打字机逐字铺开）：贴底时每帧跟随到底部 */
  streaming?: boolean;
  /** 额外的跟随信号（如状态文案变化），变化时若仍贴底则跟随到底部，不计未读 */
  followKey?: unknown;
  /** 会话 / 任务切换标识：变化时视为新上下文，重置贴底状态并直接落到底部 */
  resetKey?: unknown;
  /** 关闭自动跟随（外部自己有贴底逻辑时），只统计未读并给出按钮 */
  autoFollow?: boolean;
  /** 关闭后不显示按钮、也不统计未读 */
  enabled?: boolean;
  /** 阈值（px） */
  threshold?: number;
}

export interface JumpToLatestController {
  /** 用户已离开底部，显示「回到底部 / N 条新消息」按钮 */
  visible: boolean;
  /** 离开底部后新增的条数 */
  unread: number;
  /** 当前是否贴底 */
  atBottom: boolean;
  /** 贴底状态的可读引用（给外部自己的跟随逻辑复用，如 TaskThread 的 pinnedRef） */
  atBottomRef: React.RefObject<boolean>;
  /** 一键回到最新消息并重新贴底 */
  jumpToLatest: (behavior?: ScrollBehavior) => void;
}

export function useJumpToLatest(options: UseJumpToLatestOptions): JumpToLatestController {
  const {
    ref,
    count,
    streaming = false,
    followKey,
    resetKey,
    autoFollow = true,
    enabled = true,
    threshold = JUMP_TO_LATEST_THRESHOLD
  } = options;
  const [atBottom, setAtBottom] = useState(true);
  const [unread, setUnread] = useState(0);
  const atBottomRef = useRef(true);
  const countRef = useRef(count);
  const baselineRef = useRef(count);
  // 平滑滚动动画途中的中间位置会被误判成「用户上滑」，用标记位忽略掉
  const jumpingRef = useRef(false);
  const jumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const firstResetRef = useRef(true);
  countRef.current = count;

  const stopJumping = useCallback(() => {
    jumpingRef.current = false;
    if (jumpTimerRef.current) {
      clearTimeout(jumpTimerRef.current);
      jumpTimerRef.current = null;
    }
  }, []);

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = "smooth") => {
      const el = ref.current;
      atBottomRef.current = true;
      baselineRef.current = countRef.current;
      setAtBottom(true);
      setUnread(0);
      if (!el) return;
      if (behavior === "smooth" && typeof el.scrollTo === "function") {
        jumpingRef.current = true;
        if (jumpTimerRef.current) clearTimeout(jumpTimerRef.current);
        // 超时兜底：动画被打断（用户又手动上滑）时也要恢复位置感知
        jumpTimerRef.current = setTimeout(() => {
          jumpingRef.current = false;
          jumpTimerRef.current = null;
        }, 700);
        el.scrollTo({ top: el.scrollHeight, behavior });
      } else {
        stopJumping();
        el.scrollTop = el.scrollHeight;
      }
    },
    [ref, stopJumping]
  );

  useEffect(() => () => stopJumping(), [stopJumping]);

  // 监听滚动位置：判断是否贴底，回到底部时清零未读。
  // 滚动容器可能在渲染中被替换（群聊切到任务板再切回、任务详情切到执行视图再切回），
  // 所以每次渲染后都校准绑定的元素，避免监听落在已经卸载的旧节点上。
  const onScrollRef = useRef<() => void>(() => {});
  onScrollRef.current = () => {
    const el = ref.current;
    if (!el) return;
    const near = isNearBottom(el, threshold);
    if (near) stopJumping();
    else if (jumpingRef.current) return;
    if (near === atBottomRef.current) return;
    atBottomRef.current = near;
    setAtBottom(near);
    if (near) {
      baselineRef.current = countRef.current;
      setUnread(0);
    }
  };
  const boundRef = useRef<HTMLElement | null>(null);
  const listenerRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (boundRef.current === ref.current) return;
    if (boundRef.current && listenerRef.current) {
      boundRef.current.removeEventListener("scroll", listenerRef.current);
    }
    boundRef.current = ref.current;
    listenerRef.current = null;
    if (!boundRef.current) return;
    const listener = () => onScrollRef.current();
    listenerRef.current = listener;
    boundRef.current.addEventListener("scroll", listener, { passive: true });
  });
  useEffect(
    () => () => {
      if (boundRef.current && listenerRef.current) {
        boundRef.current.removeEventListener("scroll", listenerRef.current);
      }
    },
    []
  );

  // 内容变化：贴底时跟随，离开底部时累计未读
  useEffect(() => {
    if (!enabled) return;
    if (atBottomRef.current) {
      baselineRef.current = count;
      setUnread(0);
      if (!autoFollow) return;
      const el = ref.current;
      if (el) el.scrollTop = el.scrollHeight;
      return;
    }
    setUnread(unreadDelta(count, baselineRef.current));
  }, [count, enabled, autoFollow, ref]);

  // 额外跟随信号（如「执行中」提示条出现）
  useEffect(() => {
    if (!enabled || !autoFollow || !atBottomRef.current) return;
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [followKey, enabled, autoFollow, ref]);

  // 流式输出时内容每帧都在长高：贴底时逐帧跟随（离开底部后立刻停手）
  useEffect(() => {
    if (!enabled || !streaming || !autoFollow) return;
    if (typeof requestAnimationFrame !== "function") return;
    let raf = 0;
    const tick = () => {
      const el = ref.current;
      if (el && atBottomRef.current) {
        const target = el.scrollHeight - el.clientHeight;
        if (target - el.scrollTop > 1) el.scrollTop = target;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [streaming, enabled, autoFollow, ref]);

  // 切换会话 / 任务：直接落到底部并重置未读
  useEffect(() => {
    if (firstResetRef.current) {
      firstResetRef.current = false;
      return;
    }
    atBottomRef.current = true;
    baselineRef.current = countRef.current;
    stopJumping();
    setAtBottom(true);
    setUnread(0);
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [resetKey, ref, stopJumping]);

  return {
    visible: enabled && !atBottom,
    unread,
    atBottom,
    atBottomRef,
    jumpToLatest: scrollToBottom
  };
}
