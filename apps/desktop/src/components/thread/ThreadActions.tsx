import React, { useCallback, useRef, useState } from "react";
import { ArrowLeft, Brain, Cloud, Ellipsis, ExternalLink, RefreshCw } from "lucide-react";
import { Popover } from "radix-ui";
import { useI18n } from "../../lib/i18n";
import { TaskCloudHistory } from "../TaskCloudHistory";
import { ThreadMemoryPanel } from "../ThreadMemoryControls";

type View = "actions" | "history" | "memory";
type Props = {
  taskId: string;
  localLastSeq: number;
  showMemory: boolean;
  memoryDisabled?: boolean;
  onRefresh: () => void;
  onOpenWeb: () => void;
};
const ROW = "oc-button flex min-h-8 w-full justify-start gap-2 px-2 text-left text-xs";
const ICON = "oc-button oc-button--icon oc-button--compact h-8 w-8 shrink-0";

/** Keep navigation and secondary actions off the thread's always-visible toolbar.
 * A single focus surface (not nested popovers) owns both the list and its detail pages. */
export function ThreadActions({ taskId, localLastSeq, showMemory, memoryDisabled, onRefresh, onOpenWeb }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>("actions");
  const contentRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => { setOpen(false); setView("actions"); }, []);
  const show = (next: View) => {
    setView(next);
    requestAnimationFrame(() => contentRef.current?.querySelector<HTMLElement>(
      next === "actions" ? `[data-thread-action="${view}"]` : "[data-actions-back]"
    )?.focus());
  };
  const label = t("thread.actions.title");
  return (
    <Popover.Root open={open} onOpenChange={value => { if (value) setOpen(true); else close(); }}>
      <Popover.Trigger type="button" className={ICON} title={label} aria-label={label}>
        <Ellipsis size={16} aria-hidden />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={6} collisionPadding={8}
          aria-label={label} ref={contentRef}
          className={`oc-dialog-surface z-[100] max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-16px)] overflow-y-auto ${view === "actions" ? "w-48 p-1.5" : "w-80 p-3"}`}>
          {view !== "actions" && (
            <button type="button" className="oc-button oc-button--compact mb-2 gap-1 px-1 text-xs text-fg-muted"
              data-actions-back onClick={() => show("actions")}><ArrowLeft size={13} aria-hidden />{label}</button>
          )}
          {view === "actions" && <>
            <button className={ROW} type="button" data-thread-action="history" onClick={() => show("history")}>
              <Cloud size={14} aria-hidden />{t("task.cloudHistory")}
            </button>
            {showMemory && <button className={ROW} type="button" data-thread-action="memory"
              disabled={memoryDisabled} onClick={() => show("memory")}><Brain size={14} aria-hidden />{t("memory.thread.title")}</button>}
            <button className={ROW} type="button" onClick={() => { close(); onRefresh(); }}>
              <RefreshCw size={14} aria-hidden />{t("thread.actions.refresh")}
            </button>
            <button className={ROW} type="button" onClick={() => { close(); onOpenWeb(); }}>
              <ExternalLink size={14} aria-hidden />{t("thread.actions.web")}
            </button>
          </>}
          {view === "history" && <TaskCloudHistory taskId={taskId} localLastSeq={localLastSeq} onAccountChange={close} />}
          {view === "memory" && showMemory && <ThreadMemoryPanel target={{ kind: "task", id: taskId }} disabled={memoryDisabled} />}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
