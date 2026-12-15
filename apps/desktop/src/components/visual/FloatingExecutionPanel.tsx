import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { Maximize2, Minimize2, Minus, Network } from "lucide-react";
import { AgentVisualBoard, type AgentVisualBoardProps } from "./AgentVisualBoard";

export function FloatingExecutionPanel({
  open,
  onClose,
  ...board
}: AgentVisualBoardProps & { open: boolean; onClose: () => void }) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      // Don't steal focus when the user has already moved on to the conversation or composer.
      const active = document.activeElement;
      if (previous instanceof HTMLElement && previous.isConnected &&
        (active === document.body || active?.closest("[data-execution-overlay]"))) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [open, board.task?.id]);

  return (
    <section
      aria-labelledby={titleId}
      data-execution-overlay
      className={`absolute z-30 min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-[0_14px_50px_rgba(0,0,0,0.19)] ${
        expanded
          ? "inset-2"
          : "top-2 right-2 h-[min(620px,88%)] w-[530px] max-w-[calc(100%-1rem)]"
      } ${open ? "flex" : "hidden"}`}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        onClose();
      }}
    >
      <header className="flex h-10 shrink-0 items-center gap-2 border-b border-line bg-subtle/65 px-3">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-blue/12 text-blue">
          <Network size={13} aria-hidden />
        </span>
        <h2 id={titleId} className="shrink-0 text-xs font-semibold text-fg">执行视图</h2>
        <span className="min-w-0 flex-1 truncate text-[11px] text-fg-muted" title={board.task?.title || board.task?.prompt}>
          {board.task?.title || board.task?.prompt}
        </span>
        <button type="button" aria-label={expanded ? "还原执行视图" : "放大执行视图"}
          title={expanded ? "还原执行视图" : "放大执行视图"}
          aria-pressed={expanded} className="rounded-lg p-1.5 text-fg-muted hover:bg-hover hover:text-fg"
          onClick={() => setExpanded(!expanded)}>
          {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
        <button ref={closeRef} type="button" aria-label="收起执行视图" title="收起执行视图 (Esc)"
          className="rounded-lg p-1.5 text-fg-muted hover:bg-hover hover:text-fg" onClick={onClose}>
          <Minus size={15} />
        </button>
      </header>
      <AgentVisualBoard {...board} compact floating />
    </section>
  );
}
