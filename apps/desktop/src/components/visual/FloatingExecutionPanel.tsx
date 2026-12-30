import React, { useId, useLayoutEffect, useRef } from "react";
import { Minimize2, X } from "lucide-react";
import { AgentVisualBoard, type AgentVisualBoardProps } from "./AgentVisualBoard";
import { WorkflowMini } from "./WorkflowMini";
import type { InspectWorkflow } from "./execution-activity";
import type { StepDraft } from "./WorkflowStepEditor";
import { useExecutionPosition } from "./useExecutionPosition";
import "./execution-activity.css";

/** A background event may reveal the mini view. Only a user gesture expands
 * the window or moves focus. Both modes leave the conversation mounted. */
export function FloatingExecutionPanel({
  open, onClose, onInspect, onMinimize, ...board
}: AgentVisualBoardProps & {
  open: boolean;
  onClose: () => void;
  onInspect?: InspectWorkflow;
  onMinimize?: () => void;
}) {
  const titleId = useId();
  const panel = useRef<HTMLElement>(null);
  const drafts = useRef(new Map<string, StepDraft>());
  const { task } = board;
  const preview = Boolean(onInspect);
  const handle = useExecutionPosition(panel, !open || !task ? null : preview ? "activity" : "board");

  useLayoutEffect(() => {
    if (!open || !task || !panel.current) return;
    const overlay = panel.current;
    const previous = document.activeElement;
    const trigger = document.querySelector<HTMLElement>(`[data-execution-trigger="${CSS.escape(task.id)}"]`);
    if (!preview) overlay.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      if (!overlay.contains(active) && (preview || active !== document.body)) return;
      // React replaces the mini window's controls when the mode changes.
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body && document.activeElement !== overlay) return;
        if (overlay.isConnected && overlay.dataset.display === "activity") {
          overlay.querySelector<HTMLButtonElement>(".oc-flow-mini-head button")?.focus({ preventScroll: true });
          return;
        }
        const target = !preview && previous instanceof HTMLElement && previous !== document.body && previous.isConnected
          ? previous : trigger;
        target?.focus({ preventScroll: true });
      });
    };
  }, [open, preview, task?.id]);

  if (!open || !task) return null;
  const title = task.title || task.prompt;
  return <section ref={panel} tabIndex={preview ? undefined : -1}
    aria-labelledby={preview ? titleId : undefined} aria-label={preview ? undefined : "执行视图 · " + title}
    data-execution-overlay data-open="true"
    data-workflow-task={board.detail?.workflowRound === (task.round ?? 1) ? task.id : undefined}
    data-display={preview ? "activity" : "board"}
    className="oc-execution-activity oc-flow-root"
    onKeyDown={event => {
      if (event.defaultPrevented || event.nativeEvent.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    }}>
    {onInspect ? (
      <WorkflowMini {...board} task={task} titleId={titleId} handle={handle} onInspect={onInspect} onClose={onClose} />
    ) : (
      <AgentVisualBoard {...board} drafts={drafts.current} floating windowHeader={{
        handle,
        controls: <>
          {onMinimize && <button type="button" className="oc-flow-icon" onClick={onMinimize} aria-label="收起为小窗" title="收起为小窗">
            <Minimize2 size={16} />
          </button>}
          <button type="button" className="oc-flow-icon" onClick={onClose} aria-label="关闭执行视图" title="返回对话 (Esc)">
            <X size={17} />
          </button>
        </>
      }} />
    )}
  </section>;
}
