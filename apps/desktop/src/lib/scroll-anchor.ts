import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * 对话滚动的「位置锚点」纯逻辑。
 *
 * 背景：滚动容器一旦被卸载（对话流 ⇄ 执行视图切换）或被 CSS `hidden`（display:none）隐藏，
 * 浏览器会丢掉布局盒，重新出现时 scrollTop 归零 —— 用户看到的是最早的内容，必须手动下滑。
 * 因此离开前记下锚点，重新可见时按锚点恢复：
 * - 离开前贴底 → 直接回到底部（期间可能又来了新消息）
 * - 离开前在往上翻阅历史 → 回到原来的偏移量（内容变短时收敛到合法范围）
 */

/** 距底部多少 px 以内仍算「贴底」 */
export const SCROLL_PIN_THRESHOLD_PX = 80;

/** 与滚动相关的布局指标（HTMLElement 天然满足） */
export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** 离开一个滚动容器时记下的锚点 */
export interface ScrollAnchor {
  /** 离开时是否贴底 */
  pinned: boolean;
  /** 离开时的 scrollTop（未贴底时才有意义） */
  top: number;
}

/** 该容器最多能滚动到的偏移量（内容不足一屏时为 0） */
export function maxScrollTop(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.clientHeight);
}

/** 当前位置是否贴底（内容不足一屏时恒为 true） */
export function isPinnedToBottom(metrics: ScrollMetrics, threshold: number = SCROLL_PIN_THRESHOLD_PX): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight < threshold;
}

/** 采样当前位置作为锚点 */
export function captureScrollAnchor(
  metrics: ScrollMetrics,
  threshold: number = SCROLL_PIN_THRESHOLD_PX
): ScrollAnchor {
  return { pinned: isPinnedToBottom(metrics, threshold), top: metrics.scrollTop };
}

/**
 * 按锚点算出恢复后的 scrollTop：
 * 贴底 → 回到底部；否则回到原偏移，并把越界值收敛到当前合法范围（内容变短时不会卡在空白处）。
 */
export function anchorScrollTop(anchor: ScrollAnchor | null | undefined, metrics: ScrollMetrics): number {
  const max = maxScrollTop(metrics);
  if (!anchor) return max;
  if (anchor.pinned) return max;
  return Math.min(Math.max(0, anchor.top), max);
}

/** 把元素滚回锚点位置，返回最终写入的 scrollTop */
export function restoreScrollAnchor(
  el: ScrollMetrics & { scrollTop: number },
  anchor: ScrollAnchor | null | undefined
): number {
  const next = anchorScrollTop(anchor, el);
  if (el.scrollTop !== next) el.scrollTop = next;
  return next;
}

/** 跨组件生命周期保存的锚点（容器被条件渲染卸载后，恢复时仍能取回离开位置） */
const anchorStore = new Map<string, ScrollAnchor>();
const MAX_STORED_ANCHORS = 32;

/** 记下某个键的锚点（超出上限时淘汰最早的，避免长期运行无限增长） */
export function storeScrollAnchor(key: string, anchor: ScrollAnchor): void {
  anchorStore.delete(key);
  anchorStore.set(key, anchor);
  while (anchorStore.size > MAX_STORED_ANCHORS) {
    const oldest = anchorStore.keys().next();
    if (oldest.done) break;
    anchorStore.delete(oldest.value);
  }
}

/** 读取某个键上的锚点 */
export function readScrollAnchor(key: string): ScrollAnchor | null {
  return anchorStore.get(key) ?? null;
}

/** 清除某个键上残留的锚点（例如切换会话、重新开始时重置） */
export function clearScrollAnchor(key: string): void {
  anchorStore.delete(key);
}

export interface ScrollAnchorOptions {
  /** 跨卸载保留锚点的键；不传则只在组件自身生命周期内保留 */
  key?: string;
  /** false 表示容器当前被条件卸载（不在 DOM 中）：暂停采样，保留已有锚点 */
  enabled?: boolean;
  /** 判定贴底的阈值，默认 SCROLL_PIN_THRESHOLD_PX */
  threshold?: number;
  /**
   * 返回 true 时暂停采样（例如切换会话后首次加载期间正在程序化贴底），
   * 避免把「内容撑高」误判成用户上滑、从而丢掉跟随底部的能力。
   */
  shouldFreeze?: () => boolean;
}

export interface ScrollAnchorHandle<T extends HTMLElement> {
  ref: React.RefObject<T | null>;
  /** 当前（或离开前）是否贴底，供「贴底才跟随新内容」的逻辑使用 */
  pinnedRef: React.MutableRefObject<boolean>;
  /** 立刻按当前滚动位置刷新锚点 */
  capture: () => void;
}

/**
 * 滚动容器锚点钩子：滚动时持续采样；容器重新出现在布局中时按锚点恢复位置。
 *
 * 容器被卸载时父组件的 layout effect 清理发生在子节点移除之后，已经读不到布局盒，
 * 所以这里不在「销毁瞬间」取数，而是靠滚动事件持续采样（贴底状态在滚动停稳时即最新）。
 * 容器被 display:none 收起时高度归零，ResizeObserver 能观察到 0 → 非 0 的恢复时机。
 *
 * 用法：`const { ref } = useScrollAnchor<HTMLDivElement>({ key: "chat" })`，
 * 把 ref 挂到 `overflow-y-auto` 容器上即可。
 */
export function useScrollAnchor<T extends HTMLElement>(options: ScrollAnchorOptions = {}): ScrollAnchorHandle<T> {
  const { key, enabled = true, threshold = SCROLL_PIN_THRESHOLD_PX, shouldFreeze } = options;
  const ref = useRef<T | null>(null);
  const anchorRef = useRef<ScrollAnchor | null>(key ? readScrollAnchor(key) : null);
  const pinnedRef = useRef(anchorRef.current ? anchorRef.current.pinned : true);
  const prevKeyRef = useRef<string | undefined>(key);
  const freezeRef = useRef(shouldFreeze);
  freezeRef.current = shouldFreeze;

  const sample = useCallback(
    (el: T) => {
      // 容器不可见时读到的指标全是 0，不能拿来覆盖已有锚点
      if (el.clientHeight <= 0) return;
      if (freezeRef.current?.()) return;
      const anchor = captureScrollAnchor(el, threshold);
      anchorRef.current = anchor;
      pinnedRef.current = anchor.pinned;
      if (key) storeScrollAnchor(key, anchor);
    },
    [key, threshold]
  );

  const capture = useCallback(() => {
    const el = ref.current;
    if (el) sample(el);
  }, [sample]);

  // key 变化（例如切到另一个会话）：换到该键自己的锚点，避免沿用上一个会话的位置
  if (prevKeyRef.current !== key) {
    prevKeyRef.current = key;
    anchorRef.current = key ? readScrollAnchor(key) : null;
    pinnedRef.current = anchorRef.current ? anchorRef.current.pinned : true;
  }

  useLayoutEffect(() => {
    if (!enabled) return;
    const el = ref.current;
    if (!el) return;

    // 容器刚挂载 / 刚从 display:none 恢复：按锚点回到离开时的位置
    const restore = () => {
      if (el.clientHeight <= 0) return;
      restoreScrollAnchor(el, anchorRef.current);
      // 恢复后仍以离开时的贴底语义为准（贴底 → 继续跟随新内容）
      if (anchorRef.current) pinnedRef.current = anchorRef.current.pinned;
    };

    let visible = el.clientHeight > 0;
    if (visible) restore();

    const onScroll = () => {
      if (!visible) return;
      sample(el);
    };
    el.addEventListener("scroll", onScroll, { passive: true });

    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (el.clientHeight <= 0) {
              // 被 CSS hidden 收起：保留上一次采样到的锚点，等重新有高度再恢复
              visible = false;
              return;
            }
            if (!visible) {
              visible = true;
              restore();
            }
          });
    observer?.observe(el);

    return () => {
      observer?.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, [enabled, key, threshold, sample]);

  return { ref, pinnedRef, capture };
}
