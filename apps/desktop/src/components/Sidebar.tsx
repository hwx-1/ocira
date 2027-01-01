import "../styles/compact-sidebar.css";
import "../styles/sidebar.css";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Popover } from "radix-ui";
import { SidebarProject } from "./SidebarProject";
import { bindingOf, formatKeys, subscribeShortcuts } from "../lib/shortcuts";
import { ProjectHistoryButton, SidebarHistory } from "./SidebarHistory";
import { priorityThread, TaskState } from "./TaskFeedback";
import { OciraMark } from "./OciraMark";
import { BotAvatar } from "./BotAvatar";
import { BOT_AVATAR_MOTION_BUDGET } from "../lib/bot-avatar-state";
import {
  Search, PanelsTopLeft,
  Bot,
  Brain,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Cpu,
  CircleUserRound,
  FolderPlus,
  LayoutGrid,
  LogOut,
  MessageSquare,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Settings,
  ShieldAlert,
  UsersRound,
  SquarePen,
  Upload,
  Users
} from "lucide-react";
import type { BotInfo, ChatSessionInfo } from "@myagent/protocol-sdk";
import type { ConnectionState } from "../lib/daemon-rpc";
import { t, useI18n } from "../lib/i18n";
import type { ApprovalItem, ProjectInfo, TaskSummary } from "../lib/workspace-types";
import { sortTasksByActivity } from "../lib/task-activity";
import { ProjectPickerDialog } from "./ProjectPickerDialog";
import type { SectionId } from "./settings/registry";

interface SidebarProps {
  navigationRef?: React.Ref<HTMLDivElement>;
  tasks: TaskSummary[];
  approvals: ApprovalItem[];
  projects: ProjectInfo[];
  selectedId: string | null;
  /** 跑完时用户不在该会话里的任务：侧栏显示未读点，点进去即清除 */
  unreadTaskIds?: ReadonlySet<string>;
  onSelect: (taskId: string) => void;
  onInspect?: (taskId: string) => void;
  /** 归档任务（设置页「已归档会话」可恢复） */
  onArchiveTask?: (taskId: string) => void;
  onProjectActivity?: (path: string) => void;
  onNewThread: (workspacePath?: string) => void;
  onOpenExperts: () => void;
  onOpenModels: () => void;
  onOpenChat: () => void;
  sessions?: ChatSessionInfo[];
  activeSessionId?: string | null;
  onOpenSession?: (id: string) => void;
  onOpenGroups: () => void;
  onNewGroup: () => void;
  onOpenBots: () => void;
  onQuickCreateBot?: (mode: "blank" | "templates" | "import") => void;
  bots: BotInfo[];
  activeBotId: string | null;
  onOpenBot: (botId: string) => void;
  onOpenPlugins: () => void;
  onOpenMemory: () => void;
  onOpenSettings: (section?: SectionId) => void;
  onAddProject: (path: string, name?: string) => Promise<ProjectInfo>;
  onRequestRemoveProject: (project: ProjectInfo) => void;
  onOpenProjectArchive?: (path: string) => void;
  compact: boolean;
  onToggleCompact: () => void;
  onSearch: () => void;
  onWorkspace: () => void;
  activePage: string;
  pendingGroups: number;
  chatActive: boolean;
  groupsActive: boolean;
  settingsActive: boolean;
  connState: ConnectionState;
  accountName: string;
  nickname: string;
  accountChip: string;
  busy: boolean;
  onLogout: () => void;
}

/** 导航项：图标 + 文案 + 可选角标；激活态用 active 底色，其余 hover 才亮 */
function NavButton({
  icon,
  label,
  active,
  title,
  shortcut,
  badge,
  onClick
}: {
  icon: React.ReactNode;
  label: string;
  active?: boolean;
  title?: string;
  shortcut?: string;
  badge?: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={title ?? label}
      aria-current={active ? "page" : undefined}
      onClick={onClick}
      className={`flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] ${
        active ? "bg-active font-semibold text-fg" : "text-fg hover:bg-hover"
      }`}
    >
      <span className="shrink-0 text-fg-muted" aria-hidden="true">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {shortcut && <kbd className="text-[11px] text-fg-faint">{shortcut}</kbd>}
      {badge ? (
        <span className="oc-count" title={t("nav.pendingGroups", { count: badge })}>
          {badge}
        </span>
      ) : null}
    </button>
  );
}

/** Codex 式左侧栏：新建任务 / 对话 / 智能体团队 / 模型 / 插件 / 记忆 + 多项目分组任务线程 + 底部账户 */
export function Sidebar(props: SidebarProps) {
  const {
    tasks, approvals, projects, selectedId, unreadTaskIds, onSelect, onArchiveTask, onNewThread, onOpenExperts, onOpenModels,
    onOpenChat, onOpenGroups, onNewGroup, onOpenBots, onQuickCreateBot, bots, activeBotId, onOpenBot, onOpenPlugins, onOpenMemory,
    onOpenSettings, onAddProject, onRequestRemoveProject, onOpenProjectArchive, chatActive, groupsActive, settingsActive,
    connState, accountName, nickname, accountChip, busy, onLogout
  } = props;
  // 订阅语言切换（导航文案走 i18n）
  const { lang } = useI18n();
  const isEn = lang === "en";
  const groupRail = props.compact;
  const shortcuts = React.useSyncExternalStore(subscribeShortcuts, () =>
    ["app.newTask", "app.search", "app.sidebar"].map(bindingOf).join("|"), () => "||");
  const [newTaskKey, searchKey, sidebarKey] = shortcuts.split("|").map(key => key && formatKeys(key));
  const [navigationOpen, setNavigationOpen] = useState(false);
  useEffect(() => { if (groupRail) setNavigationOpen(false); }, [groupRail]);
  const projectList = useRef<HTMLDivElement>(null);
  const [reveal, setReveal] = useState<ProjectInfo | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  const [projectSaving, setProjectSaving] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [showBots, setShowBots] = useState(Boolean(activeBotId));
  useEffect(() => { if (activeBotId) setShowBots(true); }, [activeBotId]);
  const [botMenuOpen, setBotMenuOpen] = useState(false);
  const [botSubmenuOpen, setBotSubmenuOpen] = useState(true);
  const accountWrapRef = useRef<HTMLDivElement | null>(null);
  const botMenuRef = useRef<HTMLDivElement | null>(null);
  const botMenuCardRef = useRef<HTMLDivElement | null>(null);
  const [botSubmenuSide, setBotSubmenuSide] = useState<"right" | "left">("right");

  // 二级卡片默认向一级卡片右侧弹出；右侧剩余空间不足时翻转到左侧，避免横向溢出窗口。
  useLayoutEffect(() => {
    if (!botMenuOpen || !botSubmenuOpen) return;
    const SUBMENU_TOTAL = 164 + 8 + 12; // 二级卡片宽 + 卡片间距 + 视口安全边距
    const measure = () => {
      const rect = botMenuCardRef.current?.getBoundingClientRect();
      if (!rect) return;
      setBotSubmenuSide(window.innerWidth - rect.right < SUBMENU_TOTAL ? "left" : "right");
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [botMenuOpen, botSubmenuOpen]);

  useEffect(() => {
    if (!accountMenuOpen && !botMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (accountWrapRef.current && !accountWrapRef.current.contains(e.target as Node)) setAccountMenuOpen(false);
      if (botMenuRef.current && !botMenuRef.current.contains(e.target as Node)) setBotMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setAccountMenuOpen(false);
        setBotMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [accountMenuOpen, botMenuOpen]);

  const { groups, folderTasks, independent, unregistered } = useMemo(() => {
    // Registration controls project visibility, not whether a thread belongs to a folder.
    const registered = new Map(projects.map(project => [project.path, [] as TaskSummary[]]));
    const folderTasks: TaskSummary[] = [];
    const independent: TaskSummary[] = [];
    const unregistered: TaskSummary[] = [];
    for (const task of sortTasksByActivity(tasks)) {
      if (task.workspacePath?.trim()) {
        (registered.get(task.workspacePath) ?? unregistered).push(task);
        folderTasks.push(task);
      } else {
        independent.push(task);
      }
    }
    return { groups: projects.map(project => ({ project, list: registered.get(project.path) ?? [] })), folderTasks, independent, unregistered };
  }, [tasks, projects]);
  const selectedPath = selectedId ? tasks.find(task => task.id === selectedId)?.workspacePath : undefined;
  // A search result or a newly registered folder may be below a long, collapsed list.
  const expandProject = React.useCallback((path: string) => {
    setCollapsed(prev => {
      if (!prev.has(path)) return prev;
      const next = new Set(prev);
      next.delete(path);
      return next;
    });
  }, []);
  useLayoutEffect(() => {
    if (selectedPath) expandProject(selectedPath);
  }, [selectedPath, selectedId, expandProject]);
  useLayoutEffect(() => {
    if (!reveal) return;
    const section = Array.from(projectList.current?.querySelectorAll<HTMLElement>("[data-project-path]") ?? [])
      .find(node => node.dataset.projectPath === reveal.path);
    section?.querySelector("button")?.scrollIntoView({ block: "nearest" });
    setReveal(null);
  }, [reveal]);

  const approvalCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { taskId } of approvals) counts.set(taskId, (counts.get(taskId) ?? 0) + 1);
    return counts;
  }, [approvals]);
  const approvalTaskIds = useMemo(() => new Set(approvalCounts.keys()), [approvalCounts]);

  const toggleGroup = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const openProjectDialog = () => {
    setProjectDialogOpen(true);
  };

  /** 弹窗确认后注册已有文件夹；名称只用于侧栏展示，不改动磁盘目录名。失败由弹窗内展示。 */
  const confirmProject = async ({ path, name }: { path: string; name: string }) => {
    setProjectSaving(true);
    try {
      const info = await onAddProject(path, name);
      expandProject(info.path);
      setReveal(info);
      setProjectDialogOpen(false);
    } finally {
      setProjectSaving(false);
    }
  };

  const needsAttention = (task: TaskSummary) => approvalTaskIds.has(task.id) || !!unreadTaskIds?.has(task.id)
    || task.status === "running" || task.status === "queued" || task.status === "waiting_input";
  const renderStatus = (task: TaskSummary) => <TaskState compact
    status={approvalTaskIds.has(task.id) ? "approval" : task.status} unread={unreadTaskIds?.has(task.id)} />;

  const selectThread = (id: string) => {
    const task = tasks.find(item => item.id === id);
    if (props.onInspect && (approvalCounts.has(id) || task?.status === "waiting_input" || task?.status === "failed")) props.onInspect(id);
    else onSelect(id);
  };
  const feedback = (task: TaskSummary) => {
    const count = approvalCounts.get(task.id) ?? 0;
    if (count) return <span className="oc-thread-feedback" data-state="approval">
      {isEn ? "Review" : "待审批"}{count > 1 ? " " + count : ""}
    </span>;
    if (task.status === "waiting_input") return <span className="oc-thread-feedback" data-state="input">{isEn ? "Reply" : "待回复"}</span>;
    if (task.status === "running") return <span className="oc-thread-feedback" data-state="running">{isEn ? "Running" : "执行中"}</span>;
    if (task.status === "failed") return <span className="oc-thread-feedback" data-state="failed">{isEn ? "Failed" : "失败"}</span>;
    if (task.status === "completed" && unreadTaskIds?.has(task.id)) return <span className="oc-thread-feedback" data-state="completed">{isEn ? "Done" : "已完成"}</span>;
    return null;
  };
  const hiddenStatus = (tasks: TaskSummary[]) => {
    const count = tasks.reduce((sum, task) => sum + (approvalCounts.get(task.id) ?? 0), 0);
    if (count) return <span className="oc-thread-feedback" data-state="approval" role="img"
      aria-label={isEn ? count + " approval requests" : count + " 项待审批"}>
      <ShieldAlert size={13} aria-hidden />{count}
    </span>;
    const task = priorityThread(tasks, approvalTaskIds, unreadTaskIds);
    return task ? renderStatus(task) : null;
  };
  const threadProps = { onSelect: selectThread, onArchiveTask, renderStatus, feedback, needsAttention, onNewThread };

  const destinations = (
    <nav className="oc-destinations" aria-label={t("nav.menu")} onClick={event => {
      if ((event.target as Element).closest("button")) setNavigationOpen(false);
    }}>
      <NavButton icon={<SquarePen size={16} />} label={t("nav.newTask")} shortcut={groupRail ? undefined : newTaskKey}
        active={props.activePage === "tasks" && !selectedId} onClick={() => onNewThread()} />
      <NavButton icon={<MessageSquare size={15} />} label={t("nav.chat")} active={chatActive} onClick={onOpenChat} />
      <NavButton icon={<Users size={15} />} label={t("nav.groups")} badge={groupRail ? 0 : props.pendingGroups} active={groupsActive} onClick={onOpenGroups} />
      <NavButton icon={<UsersRound size={15} />} label={t("nav.experts")} active={props.activePage === "experts" || props.activePage === "bots"} onClick={onOpenExperts} />
      <NavButton icon={<PanelsTopLeft size={16} />} label={t("nav.workspace")} active={props.activePage === "workspace"} onClick={props.onWorkspace} />
      <NavButton icon={<Cpu size={15} />} label={t("nav.models")} active={props.activePage === "models"} onClick={onOpenModels} />
      <NavButton icon={<Package size={15} />} label={t("nav.plugins")} active={props.activePage === "plugins"} onClick={onOpenPlugins} />
      <NavButton icon={<Brain size={15} />} label={t("nav.memory")} active={props.activePage === "memory"} onClick={onOpenMemory} />
    </nav>
  );

  return (
    <aside
      className={`oc-sidebar flex h-full shrink-0 flex-col bg-sidebar px-3 pb-3 select-none ${groupRail
        ? "gc-app-rail w-[56px]" : "w-[var(--sidebar-w)]"}`}
      // macOS 悬浮标题栏：红绿灯浮在侧栏左上角，顶部留出安全高度；空白处按住可拖动窗口
      data-titlebar-inset="sidebar"
      data-tauri-drag-region
    >
      <div className="oc-sidebar-tools" data-tauri-drag-region>
        {!groupRail && <button type="button" className="oc-button oc-button--icon" aria-label={t("nav.newTask")}
          title={t("nav.newTask") + " " + newTaskKey} onClick={() => onNewThread()}><SquarePen size={16} /></button>}
        <button type="button" className="oc-button oc-button--icon" aria-label={t("shortcuts.app.search")}
          title={t("shortcuts.app.search") + " " + searchKey} onClick={props.onSearch}><Search size={16} /></button>
        <button type="button" className="oc-button oc-button--icon" aria-expanded={!groupRail}
          aria-label={t("shortcuts.app.sidebar")} title={t("shortcuts.app.sidebar") + " " + sidebarKey} onClick={props.onToggleCompact}>
          {groupRail ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          {groupRail && approvalCounts.size > 0 && <span className="oc-rail-attention" aria-label={isEn ? "Approval pending" : "有待审批的会话"} />}
        </button>
      </div>
      {groupRail ? destinations : (
        <div className="shrink-0" ref={props.navigationRef}>
          <Popover.Root open={navigationOpen} onOpenChange={setNavigationOpen}>
            <Popover.Anchor asChild>
              <div className="oc-brand-row">
                <button type="button" className="oc-brand" title={t("nav.profile")} onClick={() => onOpenSettings("account")}>
                  <OciraMark />
                </button>
                <Popover.Trigger className="oc-navigation-trigger" aria-label={t("nav.menu")} title={t("nav.menu")}>
                  <LayoutGrid size={15} />{t("nav.menu")}<ChevronDown size={13} />
                  {props.pendingGroups > 0 && <span className="oc-count"
                    title={t("nav.pendingGroups", { count: props.pendingGroups })}>{props.pendingGroups}</span>}
                </Popover.Trigger>
              </div>
            </Popover.Anchor>
            <Popover.Content className="oc-popover oc-navigation-drawer" aria-label={t("nav.menu")}
              side="bottom" align="start" sideOffset={4} collisionPadding={8}>
              {destinations}
            </Popover.Content>
          </Popover.Root>
        </div>
      )}

      {groupRail ? <div className="mt-auto">
        <NavButton icon={<Bot size={16} />} label={isEn ? "Manage Bots" : "管理全部 Bots"} onClick={onOpenBots} />
        <NavButton icon={<Settings size={16} />} label={t("nav.settings")} onClick={() => onOpenSettings("general")} />
        <NavButton icon={<span className="relative flex size-7 items-center justify-center rounded-full bg-active text-xs font-semibold">
          {(nickname || accountName || "M").slice(0, 1).toUpperCase()}
          <span className={`absolute right-0 bottom-0 size-2 rounded-full border border-surface ${connState === "open" ? "bg-green" : "bg-red"}`} />
        </span>} label={t("nav.profile") + " · " + (connState === "open" ? t("nav.engineOnline") : t("nav.engineOffline"))} onClick={() => onOpenSettings("account")} />
      </div> : <>
      {/* V2 主动作按钮：新建任务（极简纯黑） */}
      <button
        type="button"
        className="oc-button oc-button--primary oc-new-task-cta mt-2.5 flex w-full items-center justify-between px-3 py-2 text-[12.5px] font-medium"
        title={t("nav.newTask") + (newTaskKey ? " " + newTaskKey : "")}
        onClick={() => onNewThread()}
      >
        <span className="flex items-center gap-2">
          <Plus size={14} strokeWidth={2.2} aria-hidden />
          <span>{t("nav.newTask")}</span>
        </span>
        {newTaskKey && <kbd className="font-code text-[10.5px] opacity-80">{newTaskKey}</kbd>}
      </button>

      {/* Orca 风格 Bots 分组 + 右侧「+」快捷创建菜单 */}
      <div className="oc-bot-list">
        <div className="relative mb-1 flex items-center justify-between px-2 text-xs text-fg-faint" ref={botMenuRef}>
          <button
            type="button"
            onClick={onOpenBots}
            className="hover:text-fg transition-colors"
            title={isEn ? "Manage Bots" : "管理全部 Bots"}
          >
            Bots
          </button>
          {bots.length > 0 && <button type="button" className="ml-1 mr-auto flex items-center gap-1 rounded px-1 py-1 hover:bg-hover"
            aria-expanded={showBots} title={isEn ? "Bot conversations" : "Bot 会话"}
            aria-label={isEn ? "Bot conversations" : "Bot 会话"}
            onClick={() => setShowBots(value => !value)}>
            {bots.length}{showBots ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>}
          <button
            type="button"
            className="flex h-[24px] w-[24px] items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
            title={isEn ? "New Bot" : "新建 Bot"}
            aria-label={isEn ? "New Bot" : "新建 Bot"}
            aria-haspopup="menu"
            aria-expanded={botMenuOpen}
            onClick={() => {
              setBotMenuOpen((v) => !v);
              setBotSubmenuOpen(true);
            }}
          >
            <Plus size={14} />
          </button>

          {botMenuOpen && (
            /* 以「+」按钮为锚点：right-2 与行内 px-2 对齐，即卡片右边缘贴合「+」按钮右边缘
               （与账户菜单等浮层一致使用右对齐锚定）；top 为行底（= 按钮底）+ 6px，与账户菜单 6px 偏移一致 */
            <div
              className={`absolute top-[calc(100%+6px)] right-2 z-[90] flex items-start gap-2 ${
                botSubmenuSide === "left" ? "flex-row-reverse" : ""
              }`}
            >
              <div ref={botMenuCardRef} className="w-[152px] oc-popover p-1.5 text-fg">
                <button
                  type="button"
                  onMouseEnter={() => setBotSubmenuOpen(true)}
                  onClick={() => setBotSubmenuOpen(true)}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12.5px] ${
                    botSubmenuOpen ? "bg-hover font-medium text-fg" : "text-fg hover:bg-hover"
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <Bot size={13} className="text-fg-muted" />
                    <span>{isEn ? "New bot" : "新建 bot"}</span>
                  </span>
                  <ChevronRight
                    size={12}
                    className={`text-fg-faint ${botSubmenuSide === "left" ? "rotate-180" : ""}`}
                  />
                </button>
                <button
                  type="button"
                  onMouseEnter={() => setBotSubmenuOpen(false)}
                  onClick={() => {
                    setBotMenuOpen(false);
                    onNewGroup();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-fg hover:bg-hover"
                >
                  <Users size={13} className="text-fg-muted" />
                  <span>{isEn ? "New group" : "新建群组"}</span>
                </button>
              </div>

              {/* 二级卡片相对一级卡片定位：默认其在卡片行右侧（gap-2 = 8px），顶部与一级卡片顶部对齐；
                  空间不足时容器 flex-row-reverse，二级卡片翻转到一级卡片左侧 */}
              {botSubmenuOpen && (
                <div className="w-[164px] oc-popover p-1.5 text-fg">
                  <button
                    type="button"
                    onClick={() => {
                      setBotMenuOpen(false);
                      if (onQuickCreateBot) onQuickCreateBot("blank");
                      else onOpenBots();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-fg hover:bg-hover"
                  >
                    <Plus size={13} className="text-fg-muted" />
                    <span>{isEn ? "Start from scratch" : "从空白开始"}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setBotMenuOpen(false);
                      if (onQuickCreateBot) onQuickCreateBot("templates");
                      else onOpenBots();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-fg hover:bg-hover"
                  >
                    <LayoutGrid size={13} className="text-fg-muted" />
                    <span>{isEn ? "Browse templates" : "浏览模板"}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setBotMenuOpen(false);
                      if (onQuickCreateBot) onQuickCreateBot("import");
                      else onOpenBots();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-fg hover:bg-hover"
                  >
                    <Upload size={13} className="text-fg-muted" />
                    <span>{isEn ? "Import bundle…" : "导入配置包…"}</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {bots.length > 0 ? (
          <div hidden={!showBots} className="oc-bot-shortcuts space-y-0.5 overflow-y-auto">
            {bots.map((bot, botIdx) => {
              const active = bot.id === activeBotId;
              return (
                <button
                  key={bot.id}
                  type="button"
                  onClick={() => onOpenBot(bot.id)}
                  title={bot.enabled ? bot.name : `${bot.name} (${t("botChat.paused")})`}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left transition-colors ${
                    active ? "bg-active text-fg" : "text-fg hover:bg-hover"
                  }`}
                >
                  <BotAvatar avatar={bot.avatar} size="md" animated={botIdx < BOT_AVATAR_MOTION_BUDGET} />
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate text-[12.5px] leading-tight ${active ? "font-semibold" : "font-medium"}`}>
                      {bot.name}
                    </span>
                    <span className="mt-0.5 block truncate text-[10.5px] text-fg-faint">
                      {bot.enabled ? (isEn ? "Ready" : "已启用") : t("botChat.paused")}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => (onQuickCreateBot ? onQuickCreateBot("blank") : onOpenBots())}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-fg-faint hover:bg-hover hover:text-fg"
          >
            <Plus size={13} />
            <span>{isEn ? "Create your first bot" : "创建你的第一个 Bot"}</span>
          </button>
        )}
      </div>

      <div className="mt-1 mb-1.5 flex items-center justify-between px-2 text-xs text-fg-faint">
        <span className="mr-auto">{t("nav.projects")}</span>
        {folderTasks.length > 0 && <ProjectHistoryButton indicator={hiddenStatus(unregistered)} tasks={folderTasks} selectedId={selectedId}
          {...threadProps} />}
        <button
          type="button"
          className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
          title={t("projectDialog.addTitle")}
          aria-label={t("projectDialog.addTitle")}
          onClick={openProjectDialog}
        >
          <FolderPlus size={13} />
        </button>
      </div>

      <div ref={projectList} className="oc-projects min-h-0 flex-1 overflow-y-auto">
        {!projects.length && <div className="px-2 py-1.5 text-xs leading-[1.7] text-fg-faint">
          {t("projectSidebar.empty")}
        </div>}
        {groups.map(({ project, list }) => (
          <SidebarProject key={project.path} path={project.path} project={project} tasks={list} selectedId={selectedId}
            collapsed={collapsed.has(project.path)} collapsedStatus={collapsed.has(project.path) && hiddenStatus(list)} onToggle={() => toggleGroup(project.path)}
            {...threadProps}
            onProjectActivity={props.onProjectActivity} onOpenProjectArchive={onOpenProjectArchive}
            onRequestRemoveProject={onRequestRemoveProject} />
        ))}
        <SidebarHistory tasks={independent} selectedId={selectedId} sessions={props.sessions}
          activeSessionId={props.activeSessionId} onOpenSession={props.onOpenSession} {...threadProps} />
      </div>

      <div className="oc-sidebar-footer">
        <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 px-2 py-1 text-xs text-fg-muted">
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${connState === "open" ? "bg-green" : "bg-red"}`} />
          <span className="min-w-0 truncate">{connState === "open" ? t("nav.engineOnline") : t("nav.engineOffline")}</span>
        </div>
        {/* 检查更新：外置按钮（不再藏在账户菜单里），点击直接检查并推出更新卡片 */}
        <button
          type="button"
          className="oc-button oc-button--icon"
          title={t("nav.checkUpdateHint")}
          onClick={() => window.dispatchEvent(new CustomEvent("myagent:check-update"))}
        >
          <RefreshCw size={13} className="shrink-0" />
          <span className="sr-only">{t("nav.checkUpdate")}</span>
        </button>
        </div>
        <div className="oc-profile relative" ref={accountWrapRef}>
          {accountMenuOpen && (
            <div
              role="menu"
              className="absolute right-2 bottom-[calc(100%+6px)] left-2 z-[60] oc-popover p-1.5"
            >
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-fg hover:bg-hover"
                onClick={() => {
                  setAccountMenuOpen(false);
                  onOpenSettings("account");
                }}
              >
                <CircleUserRound size={14} className="shrink-0 text-fg-muted" />
                <span>{t("nav.profile")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] ${
                  settingsActive ? "bg-active text-fg" : "text-fg hover:bg-hover"
                }`}
                onClick={() => {
                  setAccountMenuOpen(false);
                  onOpenSettings("general");
                }}
              >
                <Settings size={14} className="shrink-0 text-fg-muted" />
                <span>{t("nav.settings")}</span>
              </button>
              <div className="my-1" />
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-red hover:bg-red-bg disabled:opacity-50"
                disabled={busy}
                onClick={() => {
                  setAccountMenuOpen(false);
                  onLogout();
                }}
              >
                <LogOut size={14} className="shrink-0" />
                <span>{t("nav.logout")}</span>
              </button>
            </div>
          )}
          <button
            type="button"
            className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-left text-fg hover:bg-hover"
            title="个人主页与设置"
            onDoubleClick={() => onOpenSettings("account")}
            onClick={() => setAccountMenuOpen((v) => !v)}
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-[11px] bg-active text-[11px] font-semibold text-fg-muted">
              {(nickname || accountName || "M").slice(0, 1).toUpperCase()}
            </span>
            <span className="min-w-0 flex-1 truncate text-[13px]" title={nickname || accountName}>
              {nickname || accountName || "云端账户"}
              <span className="block truncate text-[11px] text-fg-muted" title={accountChip}>{accountChip}</span>
            </span>

            <ChevronUp size={13} className={`shrink-0 text-fg-muted ${accountMenuOpen ? "" : "rotate-180"}`} />
          </button>
        </div>
      </div>

      </>}
      <ProjectPickerDialog
        open={projectDialogOpen}
        mode="register"
        busy={projectSaving}
        onClose={() => {
          if (!projectSaving) setProjectDialogOpen(false);
        }}
        onConfirm={confirmProject}
      />
    </aside>
  );
}
