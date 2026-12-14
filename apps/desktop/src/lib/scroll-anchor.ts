/**
 * 对话滚动的「位置锚点」纯逻辑。
 *
 * 背景：滚动容器一旦被卸载（对话流 ⇄ 执行视图切换）或被 `hidden`（display:none）
 * 隐藏，浏览器会丢掉它的布局盒，重新出现时 scrollTop 归零 —— 用户看到的是最早的内容，
 * 必须手动下滑。因此离开前记下锚点，重新可见时按锚点恢复：
 * - 离开前贴底 → 直接回到底部（期间可能又来了新消息）
 * - 离开前在往上翻阅历史 → 回到原来的偏移量（内容变短时收敛到合法范围）
 */

/** 距底部多少 px 以内仍算「贴底」 */
export const SCROLL_PIN_THRESHOLD_PX = 80;

export interface ScrollAnchor {
  /** 离开时是否贴底 */
  pinned: boolean;
  /** 离开时的滚动偏移（贴底时该值无意义） */
  top: number;
}

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** 默认锚点：贴底（新会话 / 新建任务时的期望位置） */
export const BOTTOM_ANCHOR: ScrollAnchor = { pinned: true, top: 0 };

/** 记录当前滚动位置（贴底判定与偏移） */
export function captureScrollAnchor(
  metrics: ScrollMetrics,
  threshold = SCROLL_PIN_THRESHOLD_PX
): ScrollAnchor {
  const distanceToBottom = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  return {
    pinned: distanceToBottom < threshold,
    top: Math.max(0, metrics.scrollTop)
  };
}

/** 重新可见时应恢复到的滚动偏移（贴底时返回一个足够大的值，由浏览器收敛到最大值） */
export function restoreScrollTop(
  anchor: ScrollAnchor,
  metrics: Pick<ScrollMetrics, "scrollHeight" | "clientHeight">
): number {
  if (anchor.pinned) return Math.max(0, metrics.scrollHeight);
  const max = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  return Math.min(Math.max(0, anchor.top), max);
}
