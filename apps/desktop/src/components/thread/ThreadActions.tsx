import React, { useCallback, useRef, useState } from "react";
import { ArrowLeft, Brain, ChevronDown, Cloud, ExternalLink, FolderOpen, GitBranch, GitCompareArrows, RefreshCw } from "lucide-react";
import { Popover } from "radix-ui";
import { useI18n } from "../../lib/i18n";
import { useShell } from "../../store/shell";
import { ChangeCounts } from "../../lib/file-icons";
import { TaskCloudHistory } from "../TaskCloudHistory";
import { ThreadMemoryPanel } from "../ThreadMemoryControls";
import { RestoreApprovals, useConversationApproval } from "../ConversationApproval";

type View = "actions" | "history" | "memory";
type Props = {
  taskId: string;
  title: string;
  project: string;
  branch?: string | null;
  metadata: string;
  changes?: { count: number; additions: number; deletions: number; open: () => void };
  localLastSeq: number;
  showMemory: boolean;
  memoryDisabled?: boolean;
  onRefresh: () => void;
  onOpenWeb: () => void;
};
const ROW = "oc-button flex min-h-[35px] w-full justify-start gap-2 px-2 text-left text-[13px]";

/** Keep navigation and secondary actions off the thread's always-visible toolbar.
 * A single focus surface (not nested popovers) owns both the list and its detail pages. */
export function ThreadActions({ taskId, title, project, branch, metadata, changes, localLastSeq, showMemory, memoryDisabled, onRefresh, onOpenWeb }: Props) {
  const { t, lang } = useI18n();
  const [open, setOpen] = useState(false);
  const grant = useConversationApproval(open ? { kind: "task", id: taskId } : undefined);
  const [view, setView] = useState<View>("actions");
  const triggerRef = useRef<HTMLButtonElement>(null);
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
      <Popover.Trigger ref={triggerRef} type="button" className="oc-thread-title" title={title} aria-label={title + " · " + label}>
        <span className="truncate">{title}</span><ChevronDown size={14} aria-hidden />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={6} collisionPadding={8}
          aria-label={label} ref={contentRef}
          className={`oc-dialog-surface z-[100] max-h-[calc(var(--radix-popover-content-available-height)/var(--ui-zoom,1))] max-w-[calc((100vw-16px)/var(--ui-zoom,1))] overflow-y-auto ${view === "actions" ? "flex w-[294px] flex-col gap-0.5 p-[7px]" : "w-80 p-3"}`}>
          {view !== "actions" && (
            <button type="button" className="oc-button oc-button--compact mb-2 gap-1 px-1 text-xs text-fg-muted"
              data-actions-back onClick={() => show("actions")}><ArrowLeft size={13} aria-hidden />{label}</button>
          )}
          {view === "actions" && <>
            <div className="space-y-2 px-2 py-2 text-xs text-fg-muted">
              <strong className="block break-words text-sm font-semibold text-fg">{title}</strong>
              <div>{metadata}</div>
              {(project || branch) && <div className="flex min-w-0 items-center gap-1.5">
                {project && <><FolderOpen size={14} className="shrink-0" aria-hidden /><span className="max-w-[42%] truncate" title={project}>{project}</span></>}
                {branch && <button type="button" className="oc-button oc-button--compact min-w-0 gap-1 px-1 text-xs"
                  title={branch} aria-label={lang === "en" ? `Open Git collaboration for ${branch}` : `当前分支 ${branch}，打开 Git 协同管理中心`}
                  onClick={() => {
                    const shell = useShell.getState();
                    if (!shell.dockOpen && triggerRef.current) triggerRef.current.dataset.toolsOpener = "true";
                    close();
                    shell.openDockTab("git");
                  }}>
                  <GitBranch size={13} className="shrink-0" aria-hidden /><span className="truncate">{branch}</span>
                </button>}
              </div>}
            </div>
            {grant && <RestoreApprovals scope={grant} onDone={close} />}
            {changes && <button type="button" className={ROW} onClick={() => { close(); changes.open(); }}>
              <GitCompareArrows size={14} aria-hidden />
              <span className="mr-auto">{lang === "en" ? "View changes" : "查看变更"} ({changes.count})</span>
              <ChangeCounts additions={changes.additions} deletions={changes.deletions} />
            </button>}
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
