import { useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { DropdownMenu } from "radix-ui";
import {
  Archive, ChevronDown, ChevronRight, Ellipsis, Folder, FolderArchive, FolderMinus,
  FolderOpen, MessageSquare, SquarePen
} from "lucide-react";
import { displayTaskTitle } from "@myagent/protocol-sdk";
import { useI18n } from "../lib/i18n";
import { baseName, relativeTime, type ProjectInfo, type TaskSummary } from "../lib/workspace-types";
import { taskActivityTime } from "../lib/task-activity";

interface ProjectActions {
  project: ProjectInfo;
  onProjectActivity?: (path: string) => void;
  onOpenProjectArchive?: (path: string) => void;
  onRequestRemoveProject: (project: ProjectInfo) => void;
}

function ProjectMenu({ project, onProjectActivity, onOpenProjectArchive, onRequestRemoveProject }: ProjectActions) {
  const { t } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  // Let the menu finish closing before handing keyboard focus to the next dialog.
  const next = useRef<(() => void) | null>(null);
  const label = t("projectSidebar.options", { name: project.name || baseName(project.path) });
  return <DropdownMenu.Root modal={false}>
    <DropdownMenu.Trigger ref={trigger} className="oc-project-icon" aria-label={label} title={label}>
      <Ellipsis size={16} />
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content className="oc-project-menu oc-popover" sideOffset={5} collisionPadding={10} align="end"
        onCloseAutoFocus={event => {
          if (!next.current) return;
          event.preventDefault();
          trigger.current?.focus({ preventScroll: true });
          const open = next.current;
          next.current = null;
          open();
        }}>
        {onProjectActivity && <DropdownMenu.Item onSelect={() => { next.current = () => onProjectActivity(project.path); }}>
          <MessageSquare size={15} />{t("projectSidebar.conversations")}
        </DropdownMenu.Item>}
        {onOpenProjectArchive && <DropdownMenu.Item onSelect={() => { next.current = () => onOpenProjectArchive(project.path); }}>
          <FolderArchive size={15} />{t("projectArchive.title")}
        </DropdownMenu.Item>}
        <DropdownMenu.Item className="text-red" onSelect={() => { next.current = () => onRequestRemoveProject(project); }}>
          <FolderMinus size={15} />{t("projectSidebar.remove")}
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>;
}

interface SidebarProjectProps extends Omit<ProjectActions, "project"> {
  path: string;
  project?: ProjectInfo;
  tasks: TaskSummary[];
  selectedId: string | null;
  collapsed: boolean;
  collapsedStatus?: ReactNode;
  onToggle: () => void;
  onNewThread: (path: string) => void;
  onSelect: (id: string) => void;
  onArchiveTask?: (id: string) => void;
  renderStatus: (task: TaskSummary) => ReactNode;
  feedback: (task: TaskSummary) => ReactNode;
  needsAttention: (task: TaskSummary) => boolean;
}

const RECENT_COUNT = 5;

export function SidebarProject({ path, project, tasks, selectedId, collapsed, collapsedStatus, onToggle, onNewThread,
  onSelect, onArchiveTask, renderStatus, feedback, needsAttention, ...actions }: SidebarProjectProps) {
  const { t } = useI18n();
  const heading = useId();
  const contents = useId();
  const [showAll, setShowAll] = useState(false);
  const name = project?.name || baseName(path);
  const extraCount = tasks.reduce((max, task) => Math.max(max, task.extraRoots?.length ?? 0), 0);
  // Keep the active thread, approvals and unread results visible even outside the recent five.
  const recent = tasks.filter((task, index) => index < RECENT_COUNT || task.id === selectedId || needsAttention(task));
  const rows = showAll ? tasks : recent;
  const selected = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest" });
  }, [selectedId, collapsed]);

  return <section className="oc-project" aria-labelledby={heading} data-project-path={path}>
    <div className="oc-project-head">
      <button className="oc-project-toggle" type="button" aria-controls={contents} aria-expanded={!collapsed}
        onClick={onToggle} title={path}>
        <span className="oc-project-folder" aria-hidden>
          {collapsed ? <Folder size={16} /> : <FolderOpen size={16} />}
          {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
        </span>
        <span id={heading} className="truncate">{name}</span>
        {collapsedStatus}
        {extraCount > 0 && <span className="shrink-0 text-[11px] text-fg-faint"
          title={t("projectSidebar.folders", { count: extraCount })}>+{extraCount}</span>}
      </button>
      <div className="oc-project-actions">
        {project && <ProjectMenu project={project} {...actions} />}
        <button type="button" className="oc-project-icon" title={t("nav.newTask")}
          aria-label={t("nav.newTask") + " (" + name + ")"} onClick={() => {
            if (collapsed) onToggle();
            onNewThread(path);
          }}>
          <SquarePen size={15} />
        </button>
      </div>
    </div>
    <div id={contents} hidden={collapsed}>
      {!collapsed && (!tasks.length
        ? <div className="oc-project-empty">{t("projectSidebar.emptyProject")}</div>
        : rows.map(task => <SidebarThread key={task.id} task={task} active={task.id === selectedId}
          selected={selected} onSelect={onSelect} onArchiveTask={onArchiveTask} renderStatus={renderStatus} feedback={feedback} />))}
      {!collapsed && recent.length < tasks.length && (
        <button type="button" className="oc-project-more" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
          {showAll ? t("projectSidebar.less") : t("projectSidebar.more", { count: tasks.length - recent.length })}
        </button>
      )}
    </div>
  </section>;
}

export function SidebarThread({ task, active, selected, onSelect, onArchiveTask, renderStatus, feedback }:
  Pick<SidebarProjectProps, "onSelect" | "onArchiveTask" | "renderStatus" | "feedback"> &
  { task: TaskSummary; active: boolean; selected: Ref<HTMLButtonElement> }) {
  const { t, lang } = useI18n();
  const label = displayTaskTitle(task);
  const title = task.prompt || label;
  const state = feedback(task);
  return <div className="oc-project-thread">
    <button ref={active ? selected : undefined} type="button" className="oc-project-select"
      aria-current={active ? "page" : undefined} onClick={() => onSelect(task.id)}
      title={task.isolation === "worktree" && task.branchName
        ? title + "\n" + (lang === "en" ? "Branch: " : "分支: ") + task.branchName : title}>
      <span className="oc-thread-marker">{renderStatus(task)}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {state ?? <span className="oc-thread-time">{relativeTime(taskActivityTime(task))}</span>}
    </button>
    {onArchiveTask && <button type="button" className="oc-project-icon oc-thread-archive"
      title={t("archived.archiveTask")} aria-label={t("archived.archiveTask") + " (" + label + ")"}
      onClick={() => onArchiveTask(task.id)}>
      <Archive size={14} />
    </button>}
  </div>;
}
