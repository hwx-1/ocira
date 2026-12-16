import React, { useId, useLayoutEffect, useRef, useState } from "react";
import {
  Activity, CheckCircle2, ChevronRight, ChevronUp, Circle, CircleAlert, CircleDashed,
  LoaderCircle, Maximize2, Minimize2, Network, ShieldAlert
} from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { AgentVisualBoard, type AgentVisualBoardProps } from "./AgentVisualBoard";
import { activityRows, type ActivityRow } from "./execution-activity";
import "./execution-activity.css";

const rowMeta = {
  pending: [Circle, "待执行", "Pending", "text-fg-muted"],
  open: [CircleDashed, "待认领", "Open", "text-fg-muted"],
  claimed: [CircleDashed, "已认领", "Claimed", "text-blue"],
  running: [LoaderCircle, "执行中", "Running", "text-blue motion-safe:animate-spin"],
  waiting_approval: [ShieldAlert, "待审批", "Approval", "text-amber"],
  completed: [CheckCircle2, "已完成", "Completed", "text-green"],
  failed: [CircleAlert, "失败", "Failed", "text-red"],
  cancelled: [Circle, "已取消", "Cancelled", "text-fg-muted"]
} as const;

function ActivityItem({ item, en }: { item: ActivityRow; en: boolean }) {
  const [Icon, zh, english, tone] = rowMeta[item.status];
  return (
    <li className="flex min-w-0 items-center gap-2.5 py-1 text-[12px] text-fg-muted">
      <Icon size={13} className={`shrink-0 ${tone}`} aria-hidden />
      <span className="sr-only">{en ? english : zh} · </span>
      <span title={item.title} className={`min-w-0 truncate ${item.status === "running" ? "text-fg" : ""}`}>{item.title}</span>
    </li>
  );
}

/**
 * Engine events may reveal a lightweight activity card. Only an explicit user action mounts the full
 * graph and moves keyboard focus. The chat & composer are never unmounted or made inert.
 */
export function FloatingExecutionPanel({
  open,
  onClose,
  onInspect,
  ...board
}: AgentVisualBoardProps & { open: boolean; onClose: () => void; onInspect?: () => void }) {
  const titleId = useId();
  const panel = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [maximized, setMaximized] = useState(false);
  const { lang, t } = useI18n();
  const en = lang === "en";
  const { task } = board;
  const preview = Boolean(onInspect);

  // Reserve only the top of the scrollable history, not a permanent extra toolbar.
  // Short conversations keep their first message and approval actions clear of the card.
  useLayoutEffect(() => {
    const card = panel.current;
    const host = card?.parentElement;
    if (!open || !preview || !card || !host) return;
    const history = host.querySelector<HTMLElement>(":scope > .overflow-y-auto");
    if (!history) return;
    const reserve = () => {
      const pinned = history.scrollHeight - history.scrollTop - history.clientHeight < 2;
      history.style.setProperty("--oc-activity-inset", `${card.offsetTop + card.offsetHeight + 12}px`);
      if (pinned) history.scrollTop = history.scrollHeight;
    };
    reserve();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(reserve) : null;
    observer?.observe(card);
    return () => {
      observer?.disconnect();
      history.style.removeProperty("--oc-activity-inset");
    };
  }, [open, preview, task?.id]);

  useLayoutEffect(() => {
    if (!open || preview) return;
    const overlay = panel.current;
    const previous = document.activeElement;
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      if (previous instanceof HTMLElement && previous.isConnected &&
          (active === document.body || overlay?.contains(active))) previous.focus({ preventScroll: true });
    };
  }, [open, preview, task?.id]);

  if (!open || !task) return null;
  const summary = preview ? activityRows(task, board.detail) : null;
  const approval = board.pendingApprovals.some(a => a.taskId === task.id);
  const status = t(`botChat.status.${approval ? "waiting_approval" : task.status}`);
  const title = task.title || task.prompt;
  const closeLabel = en ? "Collapse activity" : "收起执行视图";
  const maximize = maximized ? (en ? "Restore execution view" : "还原执行视图") : (en ? "Maximize execution view" : "放大执行视图");
  return (
    <section
      ref={panel}
      aria-labelledby={titleId}
      data-execution-overlay
      data-open="true"
      data-display={preview ? "activity" : "board"}
      data-maximized={!preview && maximized}
      className="oc-execution-activity"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <header className="flex min-w-0 shrink-0 items-center gap-1.5 px-2 py-1.5">
        <span className="ml-1.5 flex shrink-0 items-center text-fg-muted">
          {preview ? <Activity size={15} aria-hidden /> : <Network size={15} aria-hidden />}
        </span>
        <h2 id={titleId} className="m-0 shrink-0 text-[12px] font-semibold text-fg">
          {preview ? (en ? "Activity" : "活动") : t("botChat.executionView")}
        </h2>
        {preview ? (
          <span role="status" className={`min-w-0 flex-1 truncate text-[11px] ${approval || task.status === "waiting_input" ? "text-amber" : "text-fg-muted"}`}>
            {status}
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-[11px] text-fg-muted" title={title}>{title}</span>
        )}
        {summary && summary.total > 0 && (
          <span title={en ? "Completed steps" : "已完成步骤"} className="shrink-0 text-[11px] tabular-nums text-fg-muted">
            <span className="sr-only">{en ? "Completed " : "已完成 "}</span>{summary.done} / {summary.total}
          </span>
        )}
        {!preview && (
          <button type="button" aria-label={maximize} title={maximize} aria-pressed={maximized}
            className="oc-button oc-button--icon" onClick={() => setMaximized(value => !value)}>
            {maximized ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
          </button>
        )}
        <button ref={closeRef} type="button" aria-label={closeLabel} title={closeLabel + " (Esc)"}
          className="oc-button oc-button--icon" onClick={onClose}>
          <ChevronUp size={15} aria-hidden />
        </button>
      </header>
      {summary ? (
        <>
          <div className="oc-execution-steps min-h-0 overflow-y-auto px-3.5">
            {summary.rows.length ? (
              <ol className="m-0 list-none p-0">{summary.rows.map(item =>
                <ActivityItem key={item.id} item={item} en={en} />)}</ol>
            ) : (
              <div className="truncate py-1 text-xs text-fg-muted" title={title}>{title}</div>
            )}
          </div>
          <button type="button" className="oc-execution-inspect" onClick={onInspect}>
            <span className="min-w-0 flex-1 truncate text-left">
              {approval ? (en ? "Review approval" : "查看审批") : (en ? "View collaboration" : "查看协作")}
            </span>
            <ChevronRight size={13} aria-hidden />
          </button>
        </>
      ) : <AgentVisualBoard {...board} compact floating />}
    </section>
  );
}
