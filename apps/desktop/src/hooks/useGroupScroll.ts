import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { readScrollAnchor, restoreScrollAnchor, storeScrollAnchor } from "../lib/scroll-anchor";
import { unreadDelta } from "./useJumpToLatest";

/** Follow only actual layout changes. A wheel/trackpad gesture wins even if
 * the next stream update arrives before the browser delivers its scroll event. */
export function followGroupContent(el: HTMLElement, body: HTMLElement, initial: boolean, onPin: (pinned: boolean) => void) {
  let pinned = initial;
  let lastTop = el.scrollTop;
  const pin = (value: boolean) => {
    if (pinned === value) return;
    pinned = value;
    onPin(value);
  };
  const onScroll = () => {
    if (!el.clientHeight) return;
    const top = el.scrollTop;
    if (top < lastTop - 0.5 && top + el.clientHeight < el.scrollHeight - 1) pin(false);
    else if (top + el.clientHeight >= el.scrollHeight - 1) pin(true);
    lastTop = top;
  };
  const onWheel = (event: WheelEvent) => {
    if (event.deltaY < 0 && el.scrollTop > 0) pin(false);
  };
  const follow = () => {
    if (!pinned || !el.clientHeight) return;
    const top = Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(el.scrollTop - top) > 1) el.scrollTop = top;
    lastTop = top;
  };
  el.addEventListener("wheel", onWheel, { passive: true });
  el.addEventListener("scroll", onScroll, { passive: true });
  const observer = new ResizeObserver(follow);
  observer.observe(el);
  observer.observe(body);
  follow();
  return {
    jump() { pin(true); follow(); },
    dispose() {
      observer.disconnect();
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("scroll", onScroll);
      return { pinned, top: lastTop };
    }
  };
}

/** Shared by the group timeline and each independently scrollable Bot pane. */
export function useGroupScroll(enabled: boolean, key?: string, count = 0) {
  const ref = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const control = useRef<ReturnType<typeof followGroupContent> | null>(null);
  const [baseline, setBaseline] = useState<number | null>(null);
  const countRef = useRef(count);
  countRef.current = count;
  useLayoutEffect(() => {
    const el = ref.current;
    const body = bodyRef.current;
    if (!enabled || !el || !body) return;
    const anchor = key ? readScrollAnchor(key) : null;
    if (anchor) restoreScrollAnchor(el, anchor);
    const onPin = (pinned: boolean) => setBaseline(pinned ? null : countRef.current);
    onPin(anchor?.pinned ?? true);
    const controller = followGroupContent(el, body, anchor?.pinned ?? true, onPin);
    control.current = controller;
    return () => {
      const saved = controller.dispose();
      if (key) storeScrollAnchor(key, saved);
      control.current = null;
    };
  }, [enabled, key]);
  const jumpToLatest = useCallback(() => control.current?.jump(), []);
  return { ref, bodyRef, visible: enabled && baseline !== null,
    unread: baseline === null ? 0 : unreadDelta(count, baseline), jumpToLatest };
}
