import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Archive, ChevronDown, ChevronRight, History, MessageSquare, Search, SearchX, SquarePen, X } from "lucide-react";
import { displayTaskTitle, type ChatSessionInfo } from "@myagent/protocol-sdk";
import { useI18n } from "../lib/i18n";
import { useDialogFocus } from "../lib/dialog-focus";
import { taskActivityTime } from "../lib/task-activity";
import { baseName, relativeTime, type TaskSummary } from "../lib/workspace-types";
import { SidebarThread } from "./SidebarProject";

interface HistoryProps {
  tasks: TaskSummary[];
  selectedId: string | null;
  needsAttention: (task: TaskSummary) => boolean;
  renderStatus: (task: TaskSummary) => ReactNode;
  feedback: (task: TaskSummary) => ReactNode;
  onSelect: (id: string) => void;
  onNewThread: (path: string) => void;
  onArchiveTask?: (id: string) => void;
}

type Conversation = { key: string; active: boolean; updatedAt: number } &
  ({ task: TaskSummary; session?: never } | { session: ChatSessionInfo; task?: never });

interface SessionsProps extends HistoryProps {
  sessions?: ChatSessionInfo[];
  activeSessionId?: string | null;
  onOpenSession?: (id: string) => void;
}

export function standaloneConversations({ tasks, sessions, activeSessionId, selectedId }:
  Pick<SessionsProps, "tasks" | "sessions" | "activeSessionId" | "selectedId">): Conversation[] {
  const rows: Conversation[] = [];
  for (const task of tasks) {
    if (task.workspacePath?.trim() || task.worktreePath?.trim() || task.extraRoots?.length || task.botId || task.groupId || task.parentTaskId || task.workerId) continue;
    rows.push({ key: "task:" + task.id, task, updatedAt: taskActivityTime(task), active: selectedId === task.id });
  }
  for (const session of sessions ?? []) {
    if (session.projectPath?.trim() || session.botId || session.archivedAt != null) continue;
    rows.push({ key: "chat:" + session.id, session, updatedAt: session.updatedAt, active: activeSessionId === session.id });
  }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function searchHistory(tasks: TaskSummary[], query: string) {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return tasks;
  return tasks.filter(task => [displayTaskTitle(task), task.prompt, task.workspacePath, task.branchName]
    .some(field => field?.toLocaleLowerCase().includes(needle)));
}

export function SidebarHistory(props: SessionsProps) {
  const { tasks, selectedId, sessions, activeSessionId, onOpenSession } = props;
  const { t, lang } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const selected = useRef<HTMLButtonElement>(null);
  const rows = useMemo(() => standaloneConversations({ tasks, selectedId, sessions, activeSessionId }),
    [tasks, selectedId, sessions, activeSessionId]);
  useLayoutEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest" });
  }, [selectedId, activeSessionId]);
  if (!rows.length) return null;
  const recent = rows.filter((row, index) => index < 3 || row.active || row.task && props.needsAttention(row.task));
  const heading = t("projectSidebar.history");
  return <section className="oc-history" aria-label={heading}>
    {rows.length > recent.length ? (
      <button type="button" className="oc-history-opener" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <span className="mr-auto truncate">{heading}</span>
        <span>{rows.length}</span>{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
    ) : <div className="oc-history-heading">{heading}</div>}
    {(expanded ? rows : recent).map(({ key, task, session, active }) => {
      if (task) return <SidebarThread key={key} task={task} selected={selected} active={active} onSelect={props.onSelect}
        onArchiveTask={props.onArchiveTask} renderStatus={props.renderStatus} feedback={props.feedback} />;
      const title = session.title || (lang === "en" ? "Untitled chat" : "未命名会话");
      return <div key={key} className="oc-project-thread">
        <button type="button" ref={active ? selected : undefined} className="oc-project-select"
          aria-current={active ? "page" : undefined} onClick={() => onOpenSession?.(session.id)} title={title}>
          <span className="oc-thread-marker"><MessageSquare size={13} className="text-fg-faint" /></span>
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <span className="oc-thread-time">{relativeTime(session.updatedAt)}</span>
        </button>
      </div>;
    })}
  </section>;
}

export function ProjectHistoryButton({ indicator, ...props }: HistoryProps & { indicator?: ReactNode }) {
  const en = useI18n().lang === "en";
  const [open, setOpen] = useState(false);
  const label = en ? "Project history" : "项目历史";
  return <>
    <button type="button" className="oc-project-icon oc-history-icon" aria-haspopup="dialog" aria-expanded={open} aria-label={label} title={label}
      onClick={() => setOpen(true)}>{indicator}<History size={14} /></button>
    {open && <HistoryDialog {...props} headingText={label} onClose={() => setOpen(false)} />}
  </>;
}

function HistoryDialog({ tasks, needsAttention, selectedId, renderStatus, feedback, onSelect, onNewThread, onArchiveTask, onClose, headingText }:
  HistoryProps & { headingText: string; onClose: () => void }) {
  const { lang, t } = useI18n();
  const en = lang === "en";
  const heading = useId();
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(false);
  const [limit, setLimit] = useState(50);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const dialog = useDialogFocus({ onClose, initialFocus: "input" });
  const attention = useMemo(() => tasks.filter(needsAttention), [tasks, needsAttention]);
  const matches = useMemo(() => searchHistory(pending ? attention : tasks, query), [pending, tasks, attention, query]);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
    setLimit(50);
  }, [query, pending]);
  const open = (task: TaskSummary) => { onClose(); onSelect(task.id); };
  const placeholder = en ? "Search conversations or folders" : "搜索会话或目录";
  const clear = () => { setQuery(""); input.current?.focus(); };
  return createPortal(
    <div className="oc-dialog-backdrop fixed inset-0 z-[160] flex items-center justify-center p-4"
      onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={heading} className="oc-dialog-surface oc-history-dialog"
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape" && query) { event.preventDefault(); clear(); return; }
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          const rows = Array.from(list.current?.querySelectorAll<HTMLButtonElement>("[data-history-select]") ?? []);
          const i = rows.findIndex(row => row === event.target);
          if (i < 0 && event.target !== input.current) return;
          event.preventDefault();
          if (event.key === "ArrowUp" && i === 0) input.current?.focus();
          else rows[event.key === "ArrowDown" ? Math.min(i + 1, rows.length - 1) : i - 1]?.focus();
        }}>
        <div className="flex items-center justify-between gap-2">
          <h2 id={heading}>{headingText}</h2>
          <button type="button" className="oc-button oc-button--icon" aria-label={en ? "Close" : "关闭"} onClick={onClose}><X size={17} /></button>
        </div>
        <div className="oc-search-field">
          <Search size={16} aria-hidden />
          <input ref={input} className="oc-field-inner" value={query} placeholder={placeholder} aria-label={placeholder}
            onChange={event => setQuery(event.target.value)} onKeyDown={event => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && matches.length) open(matches[0]);
            }} />
          {query && <button type="button" className="oc-button oc-button--icon" aria-label={en ? "Clear search" : "清空搜索"} onClick={clear}><X size={14} /></button>}
        </div>
        <div className="flex items-center gap-2">
          <button type="button" className="oc-button" aria-pressed={!pending} onClick={() => setPending(false)}>{en ? "All" : "全部"} {tasks.length}</button>
          <button type="button" className="oc-button" aria-pressed={pending} onClick={() => setPending(true)}>{en ? "Needs attention" : "待处理"} {attention.length}</button>
          <span className="ml-auto text-xs text-fg-muted" role="status">{en ? matches.length + " results" : matches.length + " 条会话"}</span>
        </div>
        <div className="oc-history-results" ref={list}>
          {matches.slice(0, limit).map(task => {
            const label = displayTaskTitle(task);
            const path = task.workspacePath;
            return <div key={task.id} className="oc-history-item">
              <button type="button" data-history-select aria-current={task.id === selectedId ? "page" : undefined}
                title={[task.prompt || label, path, task.branchName].filter(Boolean).join("\n")} onClick={() => open(task)}>
                <span className="oc-thread-marker">{renderStatus(task)}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{label}</span>
                  <span className="mt-1 block truncate text-xs text-fg-muted">{path}{task.branchName && " · " + task.branchName}</span>
                </span>
                {feedback(task) ?? <span className="oc-thread-time">{relativeTime(taskActivityTime(task))}</span>}
              </button>
              {path && <button type="button" className="oc-button oc-button--icon" title={t("nav.newTask") + " (" + baseName(path) + ")"}
                onClick={() => { onClose(); onNewThread(path); }}><SquarePen size={15} /></button>}
              {onArchiveTask && <button type="button" className="oc-button oc-button--icon" title={t("archived.archiveTask") + " (" + label + ")"}
                onClick={() => onArchiveTask(task.id)}><Archive size={15} /></button>}
            </div>;
          })}
          {matches.length > limit && <button type="button" className="oc-button w-full" onClick={() => setLimit(n => n + 50)}>
            {t("projectSidebar.more", { count: matches.length - limit })}
          </button>}
          {!matches.length && <div className="flex flex-col items-center gap-3 py-12 text-fg-muted">
            <SearchX size={25} />
            {query ? (en ? "No matching conversations" : "没有匹配的会话") : (en ? "You're all caught up" : "没有待处理会话")}
          </div>}
        </div>
      </div>
    </div>, document.body);
}
