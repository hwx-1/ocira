import { useLayoutEffect, useRef, type HTMLAttributes, type RefObject } from "react";

type Display = "activity" | "board";
type Offset = { x: number; y: number };

export function fitOffset(value: number, anchor: number, size: number, available: number) {
  const gap = Math.max(0, Math.min(8, (available - size) / 2));
  return Math.max(gap - anchor, Math.min(value, available - gap - size - anchor));
}

/** Both sizes stay within the current transcript, clear of the toolbar and composer. */
export function useExecutionPosition(panel: RefObject<HTMLElement | null>, display: Display | null) {
  const positions = useRef<Record<Display, Offset>>({ activity: { x: 0, y: 0 }, board: { x: 0, y: 0 } });
  const rendered = useRef<Offset>({ x: 0, y: 0 });
  const drag = useRef<{ pointer: number; x: number; y: number; scale: number; start: Offset } | null>(null);

  const move = ({ x, y }: Offset, remember = true) => {
    const card = panel.current;
    const host = card?.parentElement;
    if (!display || !card || !host || !host.clientWidth || !host.clientHeight) return;
    // offsetLeft / Top are the untranslated CSS anchor, including after a resize.
    x = fitOffset(x, card.offsetLeft, card.offsetWidth, host.clientWidth);
    y = fitOffset(y, card.offsetTop, card.offsetHeight, host.clientHeight);
    rendered.current = { x, y };
    if (remember) positions.current[display] = rendered.current;
    card.style.translate = x || y ? `${x}px ${y}px` : "";
  };

  useLayoutEffect(() => {
    const card = panel.current;
    const host = card?.parentElement;
    if (!display || !card || !host) return;
    const resize = () => {
      if (display === "activity") {
        // Below the 1440px design's 1192px workspace the right gutter
        // becomes too narrow for the two-line progress preview.
        card.dataset.layout = host.clientWidth >= 1500 && host.clientHeight >= 420 ? "graph" :
          host.clientHeight < 170 || host.clientWidth < 1192 ? "slim" : "compact";
      }
      move(positions.current[display], false);
    };
    resize();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : undefined;
    observer?.observe(host);
    observer?.observe(card);
    return () => {
      drag.current = null;
      delete card.dataset.dragging;
      delete card.dataset.layout;
      observer?.disconnect();
    };
  }, [display, panel]);

  const end = (event: React.PointerEvent<HTMLElement>) => {
    if (drag.current?.pointer !== event.pointerId) return;
    drag.current = null;
    if (panel.current) delete panel.current.dataset.dragging;
  };
  const handle: HTMLAttributes<HTMLElement> = {
    tabIndex: 0,
    title: "拖动移动浮窗，双击复位",
    onPointerDown(event) {
      const card = panel.current;
      if (!card || !display || event.button !== 0 || drag.current || (event.target as Element).closest("button, a, input, select, textarea, summary")) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY,
        scale: card.getBoundingClientRect().width / card.offsetWidth || 1, start: rendered.current };
      card.dataset.dragging = "true";
    },
    onPointerMove(event) {
      const d = drag.current;
      if (!d || d.pointer !== event.pointerId) return;
      move({ x: d.start.x + (event.clientX - d.x) / d.scale, y: d.start.y + (event.clientY - d.y) / d.scale });
    },
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: end,
    onDoubleClick(event) {
      if (!(event.target as Element).closest("button, a, input, select, textarea, summary")) move({ x: 0, y: 0 });
    },
    onKeyDown(event) {
      if (!display || event.target !== event.currentTarget || event.nativeEvent.isComposing) return;
      const { x, y } = rendered.current;
      const step = event.shiftKey ? 48 : 12;
      switch (event.key) {
        case "ArrowLeft": move({ x: x - step, y }); break;
        case "ArrowRight": move({ x: x + step, y }); break;
        case "ArrowUp": move({ x, y: y - step }); break;
        case "ArrowDown": move({ x, y: y + step }); break;
        case "Home": move({ x: 0, y: 0 }); break;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
    }
  };
  return handle;
}
