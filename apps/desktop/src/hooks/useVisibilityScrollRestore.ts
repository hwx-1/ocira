import { useEffect, useRef, type RefObject } from "react";

/**
 * 容器被 `hidden`（display:none）隐藏时布局盒被销毁，浏览器会把 scrollTop 归零；
 * 重新可见时调用 restore 找回离开前的位置（否则用户看到的是最早的内容）。
 *
 * `enabled` 为 false 时（例如容器的父级改为条件渲染、根本不在 DOM 里）不挂监听，
 * 由调用方在挂载/切换视图时自行恢复。
 */
export function useVisibilityScrollRestore<T extends HTMLElement>(
  ref: RefObject<T | null>,
  restore: () => void,
  enabled = true
): void {
  const restoreRef = useRef(restore);
  restoreRef.current = restore;

  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled || typeof ResizeObserver === "undefined") return;
    let visible = el.clientHeight > 0;
    const observer = new ResizeObserver(() => {
      const nowVisible = el.clientHeight > 0;
      // 只在「隐藏 → 可见」的边沿恢复，普通尺寸变化（窗口缩放、开合侧栏）不动滚动位置
      if (nowVisible && !visible) restoreRef.current();
      visible = nowVisible;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, enabled]);
}
