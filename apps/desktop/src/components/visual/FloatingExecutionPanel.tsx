import React, { useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ChevronRight, FolderClosed, Minimize2 } from "lucide-react";
import { AgentVisualBoard, type AgentVisualBoardProps } from "./AgentVisualBoard";
import { WorkflowMini } from "./WorkflowMini";
import type { InspectWorkflow } from "./execution-activity";
import type { StepDraft } from "./WorkflowStepEditor";
import "./execution-activity.css";

/** A background event may reveal the mini view but only a user gesture may
 * cover the workspace or move focus. Keep the chat and its draft mounted. */
export function FloatingExecutionPanel({
  open, onClose, onInspect, onMinimize, previewHost, ...board
}: AgentVisualBoardProps & {
  open: boolean;
  onClose: () => void;
  onInspect?: InspectWorkflow;
  onMinimize?: () => void;
  previewHost?: HTMLElement | null;
}) {
  const titleId = useId();
  const panel = useRef<HTMLElement>(null);
  const drafts = useRef(new Map<string, StepDraft>());
  const { task } = board;
  const preview = Boolean(onInspect);
  useLayoutEffect(() => {
    if (!open || !preview || previewHost) return;
    const card = panel.current;
    const host = card?.parentElement;
    if (!card || !host) return;
    const resize = () => {
      card.dataset.layout = host.clientWidth >= 1000 && host.clientHeight >= 390 ? "side" :
        host.clientHeight < 470 ? "slim" : "stack";
    };
    resize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    return () => observer.disconnect();
  }, [open, preview, previewHost, task?.id]);

  useLayoutEffect(() => {
    if (!open || preview) return;
    const overlay = panel.current;
    const previous = document.activeElement;
    overlay?.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      if (previous instanceof HTMLElement && previous.isConnected && (active === document.body || overlay?.contains(active))) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [open, preview, task?.id]);

  if (!open || !task) return null;
  const title = task.title || task.prompt;
  const project = (task.workspacePath || "").split(/[\\/]/).filter(Boolean).at(-1);
  const inspect = <section ref={panel} tabIndex={preview ? undefined : -1} aria-labelledby={titleId} data-execution-overlay data-open="true"
    data-workflow-task={board.detail?.workflowRound === (task.round ?? 1) ? task.id : undefined}
    data-display={preview ? "activity" : "board"} data-maximized={!preview}
    data-layout={preview && previewHost ? "dock" : undefined}
    className="oc-execution-activity oc-flow-root"
    onKeyDown={event => {
      if (event.defaultPrevented || event.nativeEvent.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (event.key === "Tab" && !preview) {
        const focusable = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], textarea, input, summary, [tabindex="0"]'
        )).filter(el => el.getClientRects().length > 0 && el.tabIndex >= 0);
        const edge = event.shiftKey ? focusable[0] : focusable.at(-1);
        if (edge === event.target) {
          event.preventDefault();
          (event.shiftKey ? focusable.at(-1) : focusable[0])?.focus();
        }
      }
    }}>
    {onInspect ? <WorkflowMini {...board} task={task} titleId={titleId} onInspect={onInspect} onClose={onClose} /> : <>
      <header className="oc-flow-titlebar" data-tauri-drag-region>
        <button type="button" onClick={onClose} title="返回对话 (Esc)"><ArrowLeft size={16} />返回对话</button>
        <div id={titleId} data-tauri-drag-region>
          {project && <><FolderClosed size={16} /><span title={task.workspacePath}>{project}</span><ChevronRight size={14} /></>}
          <strong title={title}>{title}</strong>
        </div>
        {onMinimize && <button type="button" onClick={onMinimize}><Minimize2 size={15} />收起为小窗</button>}
      </header>
      <AgentVisualBoard {...board} drafts={drafts.current} floating />
    </>}
  </section>;
  if (preview) return previewHost ? createPortal(inspect, previewHost) : inspect;
  return typeof document !== "undefined" ? createPortal(inspect, document.body) : inspect;
}
