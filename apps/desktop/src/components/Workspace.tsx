import { ConfirmationHost } from "./ConfirmAction";
import { GroupModelNames } from "./group/GroupModelNames";
import { CopyButton } from "./thread/Markdown";
import React, { lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import type { ApprovalPolicy, ArtifactDeliveryMode, AttachmentInfo, DesktopCloudAccount, SandboxMode, TaskModelChoice } from "@myagent/protocol-sdk";
import { executionTask, useExecutionActivity, type ActivityTask, type ExecutionFocus, type InspectWorkflow } from "./visual/execution-activity";
import { savedFolders, uniqueFolders } from "../lib/project-folders";
import { approvalLabelKey } from "../lib/permission-presets";
import type { FileReviewScope } from "../hooks/useFileReviewScope";
import { useTaskFiles } from "../hooks/useTaskFiles";
import { useWorkspace } from "../hooks/useWorkspace";
import { useChat } from "../hooks/useChat";
import { useCollab } from "../hooks/useCollab";
import { useDaemonSettings } from "../hooks/useDaemonSettings";
import { useDesktopNotifications } from "../hooks/useDesktopNotifications";
import { useI18n } from "../lib/i18n";
import { useDialogPortalRef } from "../lib/dialog-focus";
import { ProjectRemoveDialog } from "./ProjectRemoveDialog";
import { ProjectNavigation, GroupShareContext, ProjectActivity, GroupShareDialog, type DiscussionDraft } from "./ProjectActivity";
import { Sidebar } from "./Sidebar";
import { TaskNotices } from "./TaskFeedback";
import { PlatformNotice } from "./PlatformAccount";
import { DesktopSearch, type Destination } from "./DesktopSearch";
import { displayTaskTitle } from "@myagent/protocol-sdk";
import { DesktopToolbar, RightDock } from "./RightDock";
import { OpenInEditorMenu } from "./OpenInEditorMenu";
import { TaskSummaryPane } from "./TaskSummaryPane";
import { FloatingExecutionPanel } from "./visual/FloatingExecutionPanel";
import { DecisionContext } from "./visual/DecisionCard";
import { ComputerUseContext, RemoteComputerApproval } from "./visual/ComputerUseMiniWindow";
import { rewriteProgress } from "./editor/rewrite-progress";
import { TaskThread } from "./TaskThread";
import { taskPrediction } from "../lib/prompt-prediction";
import { NewThread } from "./NewThread";
// 编辑器（Monaco ~3MB）按需加载：只有第一次进「编辑器」才拉产物，不拖慢启动
const FilesView = lazy(() => import("./FilesView").then((m) => ({ default: m.FilesView })));
import type { SectionId } from "./settings/registry";
import { dockLayout } from "../lib/dock-layout";
import { handleAgentFileChange } from "../lib/dock-reveal";
import { useShell, type PaneInit } from "../store/shell";
import { usePreviewStore } from "../store/preview";
import { Composer, type PendingAttachment } from "./Composer";
import type { ConversationPermissions } from "./ExecutionPermissions";
import { conversationResumeOptions, permissionPresetPatch, type ResumeOptions } from "../lib/permission-presets";
import { McpReview } from "./McpReview";
import { FullAccessConfirmDialog } from "./FullAccessConfirmDialog";
import { canMigrateEditors } from "../lib/editor-migration";
import { finishMigrationOnboarding, migrationOnboardingPending } from "../lib/migration-onboarding";
import { BROWSER_ANNOTATE_EVENT, type BrowserAnnotationPayload } from "../lib/browser";
import { loadPrefs, notifyPrefsChanged, savePrefs } from "../lib/prefs";
import { taskRouteRequest } from "../lib/task-models";
import { availableDefault, projectModelKey, taskPickerChoice, taskPickerDisplay, useModelPreferences, withChoice } from "../lib/model-preferences";
import { resolveInlineSummons } from "../lib/summon-invocation";
import { MAX_COMPOSER_ATTACHMENTS, artifactPreviewMode, attachmentFormat, prepareComposerFiles } from "../lib/document-attachments";
import { isVisualPreviewKind, type PreviewKind } from "../lib/preview-types";
import { seedAttachmentPreviews } from "../lib/attachment-cache";
import { clearDraft, draftMatchesReturn, loadDraft, saveDraft, taskDraftKey } from "../lib/draft-store";
import { baseName, formatCount, isAbsolutePath, joinPath, type AccountOverview, type ApprovalItem, type ProjectInfo, type FileProposal, type ChatMessageView, type FsReadResult, type TaskSummary } from "../lib/workspace-types";
import { emptyTaskUnreadState, syncTaskUnread, type TaskUnreadState } from "../lib/task-activity";
import { buildGroupTaskSeed } from "../lib/group-task-open";
import { DELEGATED_OVERLAY_EVENT, DelegatedOverlayAllowed } from "../lib/delegated-overlay";
import { daemonRpc } from "../lib/daemon-rpc";
import { useShortcuts } from "../lib/shortcuts";
import { useVoiceInput } from "../hooks/useVoiceInput";
import { subscribeVoice } from "../lib/voice";
import { PetOverlay } from "./PetOverlay";

import { DeferredWorkspaceView } from "./DeferredWorkspaceView";
import { OPEN_SETTINGS_EVENT, type OpenSettingsDetail } from "./settings/settings-open-event";
import type { WorktreeDiffState } from "./ChangesPanel";
import type { DispatchJob } from "./worktrees/WorktreesView";

const GroupChatView = lazy(() => import("./GroupChatView").then(m => ({ default: m.GroupChatView })));
const ChatView = lazy(() => import("./ChatView").then(m => ({ default: m.ChatView })));
const BotChatView = lazy(() => import("./ChatView").then(m => ({ default: m.BotChatView })));
const SettingsShell = lazy(() => import("./settings/SettingsShell").then(m => ({ default: m.SettingsShell })));
const ChangesPanel = lazy(() => import("./ChangesPanel").then(m => ({ default: m.ChangesPanel })));
const ShellWorkspace = lazy(() => import("./shell/ShellWorkspace").then(m => ({ default: m.ShellWorkspace })));
const DockTerminalPane = lazy(() => import("./DockToolPanes").then(m => ({ default: m.DockTerminalPane })));
const DockBrowserPane = lazy(() => import("./DockToolPanes").then(m => ({ default: m.DockBrowserPane })));
const PreviewPane = lazy(() => import("./preview/PreviewPane").then(m => ({ default: m.PreviewPane })));
const WorktreesView = lazy(() => import("./worktrees/WorktreesView").then(m => ({ default: m.WorktreesView })));
const GitPanel = lazy(() => import("./git/GitPanel").then(m => ({ default: m.GitPanel })));
const ProjectChangesView = lazy(() => import("./changes/ChangesWorkspace").then(m => ({ default: m.ProjectChangesView })));
const TaskChangesView = lazy(() => import("./changes/TaskChangesView").then(m => ({ default: m.TaskChangesView })));
const ProjectArchiveDialog = lazy(() => import("./ProjectArchiveDialog").then(m => ({ default: m.ProjectArchiveDialog })));
const MemoryPanel = lazy(() => import("./LibraryPanels").then(m => ({ default: m.MemoryPanel })));
const ModelsModal = lazy(() => import("./models/ModelsModal").then(m => ({ default: m.ModelsModal })));
const PluginsPanel = lazy(() => import("./LibraryPanels").then(m => ({ default: m.PluginsPanel })));
const AgentTeamPanel = lazy(() => import("./AgentTeamPanel").then(m => ({ default: m.AgentTeamPanel })));
const BotsPanel = lazy(() => import("./BotsPanel").then(m => ({ default: m.BotsPanel })));
const BotQuickCreateModal = lazy(() => import("./BotCreateFlow").then(m => ({ default: m.BotQuickCreateModal })));

const MigrationModal = lazy(() => import("./MigrationWizard").then(m => ({ default: m.MigrationModal })));

const WORKSPACE_STORAGE_KEY = "myagent.desktop.workspace";
const EXTRA_ROOTS_STORAGE_KEY = "myagent.desktop.extraRoots";
const ISOLATION_STORAGE_KEY = "myagent.desktop.isolation";
const WEB_WORKBENCH_URL = "https://app.hwxzi.top";

/** 空附件常量：保证「没有待发送图片」时引用稳定，避免多余重渲染 */
const EMPTY_ATTACHMENTS: PendingAttachment[] = [];
const EMPTY_APPROVALS: ApprovalItem[] = [];
/** 逐项引用相等：数组虽被重建但元素引用未换时，复用上一份数组，避免打断子组件 memo */
function sameItemRefs<T>(a: readonly T[], b: readonly T[]): boolean {
  return a === b || (a.length === b.length && a.every((item, i) => item === b[i]));
}

const NO_EXTRA_ROOTS: string[] = [];

interface WorkspaceProps {
  session: DesktopCloudAccount | null;
  busy: boolean;
  authenticated: boolean;
  onLogout: () => void;
}

/** 登录后的 Codex 式工作台：左侧任务线程 + 中央对话流（支持同任务续跑）+ 右侧变更面板 */
export function Workspace(props: WorkspaceProps) {
  return <ConfirmationHost enabled={props.authenticated}><WorkspaceContent {...props} /></ConfirmationHost>;
}

function WorkspaceContent({ session, busy, authenticated, onLogout }: WorkspaceProps) {
  const { t, lang } = useI18n();
  const transport = useWorkspace(authenticated);
  const ws = authenticated ? transport : { ...transport, connState: "closed" as const };
  // 权限档位同时显示在 Composer；设置页复用同一份状态，避免两处各读一份
  const daemonSettings = useDaemonSettings(ws.connState === "open");
  const hiddenModelsKey = JSON.stringify([...daemonSettings.settings.models.hiddenIds].sort());
  const refreshedVisibility = useRef(hiddenModelsKey);
  useEffect(() => {
    if (ws.connState !== "open" || !daemonSettings.ready || refreshedVisibility.current === hiddenModelsKey) return;
    refreshedVisibility.current = hiddenModelsKey;
    void ws.refreshModels().catch(() => { refreshedVisibility.current = ""; });
  }, [ws.connState, ws.refreshModels, daemonSettings.ready, hiddenModelsKey]);
  useDesktopNotifications(daemonSettings.connected && ws.connState === "open", daemonSettings.settings.notifications);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspectTaskId, setInspectTaskId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;
  /** 从群聊协作/任务板跳入任务详情时记录来源群 ID，方便一键返回 */
  const [returnGroupId, setReturnGroupId] = useState<string | null>(null);
  const selectedTask =
    ws.tasks.find((t) => t.id === selectedId) ??
    (selectedId ? ws.externalTasks[selectedId] ?? null : null);
  const returnAttemptId = selectedTask?.status === "completed" ? selectedTask.returnAttemptId : undefined;
  const [workspace, setWorkspace] = useState(() => localStorage.getItem(WORKSPACE_STORAGE_KEY) ?? "");
  /** 附加根（多根工作区）：与主目录共同访问的其它本机文件夹，各自独立 Git 仓库 */
  const [folders, setFolders] = useState(() => savedFolders(localStorage.getItem(EXTRA_ROOTS_STORAGE_KEY), workspace));
  // Bind legacy arrays before a different project can replace the last primary on disk.
  useEffect(() => {
    localStorage.setItem(EXTRA_ROOTS_STORAGE_KEY, JSON.stringify(folders));
  }, [folders]);
  /** 设置页「项目外任务目录」：未选项目时任务落到这里（留空则由引擎分配独立任务目录） */
  const [defaultWorkspace, setDefaultWorkspace] = useState(() => String(loadPrefs().defaultWorkspace ?? ""));
  const effectiveWorkspace = String(workspace ?? "").trim() || String(defaultWorkspace ?? "").trim();
  const groupViewScope = JSON.stringify([session?.user.id ?? session?.user.email, effectiveWorkspace]);
  const extraRoots = folders.primary === effectiveWorkspace ? folders.extra : NO_EXTRA_ROOTS;
  const [isolation, setIsolation] = useState<"local" | "worktree">(() => {
    const stored = localStorage.getItem(ISOLATION_STORAGE_KEY);
    if (stored === "local" || stored === "worktree") return stored;
    return loadPrefs().defaultIsolation;
  });
  const promptDraftKey = taskDraftKey(session?.user.id, effectiveWorkspace, selectedId);
  const activeDraftKey = useRef(promptDraftKey);
  activeDraftKey.current = promptDraftKey;
  // Read the current key during render, including the first frame after a project switch.
  const [, refreshPrompt] = useState(0);
  const prompt = loadDraft(promptDraftKey);
  const setPrompt = useCallback((next: React.SetStateAction<string>) => {
    const value = typeof next === "function" ? next(loadDraft(promptDraftKey)) : next;
    saveDraft(promptDraftKey, value, returnAttemptId);
    refreshPrompt(n => n + 1);
  }, [promptDraftKey, returnAttemptId]);
  const [summons, setSummons] = useState<Record<string, { expertId?: string; turnBotId?: string; turnSkillIds?: string[] }>>({});
  const { expertId = "", turnBotId = "", turnSkillIds = [] } = summons[promptDraftKey] ?? {};
  const updateSummons = useCallback((patch: (typeof summons)[string]) => {
    setSummons(prev => ({ ...prev, [promptDraftKey]: { ...prev[promptDraftKey], ...patch } }));
  }, [promptDraftKey]);
  const [modelChoices, setModelChoices] = useModelPreferences(session?.user.id, "task");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [panel, setPanel] = useState<"experts" | "models" | "platform" | "plugins" | "memory" | "bots" | null>(null);
  const [view, setView] = useState<"tasks" | "chat" | "bot" | "groups" | "workspace" | "worktrees" | "git" | "changes">("tasks");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<ProjectInfo | null>(null);
  const [activityPath, setActivityPath] = useState<string>();
  const [share, setShare] = useState<DiscussionDraft>();
  const [conversation, setConversation] = useState<{ id: string; botId: string | null }>();
  const [groupRequest, setGroupRequest] = useState<{ id: string; taskId?: string; quoteResult?: boolean }>();
  const [botOrigin, setBotOrigin] = useState<{ taskId: string; botId: string; sessionId: string }>();
  useEffect(() => {
    const clear = () => {
      setRemoveTarget(null);
      setActivityPath(undefined);
      setShare(undefined);
      setConversation(undefined);
      setGroupRequest(undefined);
      setBotOrigin(undefined);
    };
    window.addEventListener("myagent:cloud-changed", clear);
    return () => window.removeEventListener("myagent:cloud-changed", clear);
  }, []);
  const [projectArchive, setProjectArchive] = useState<{ path: string } | null>(null);
  const [botChatId, setBotChatId] = useState<string | null>(null);
  const [kickoffBotId, setKickoffBotId] = useState<string | null>(null);
  const [manageBotId, setManageBotId] = useState<string | undefined>(undefined);
  const [quickCreateBotMode, setQuickCreateBotMode] = useState<"blank" | "templates" | "import" | null>(null);
  const [groupCreation, setGroupCreation] = useState<{ botId?: string; projectPath?: string } | null>(null);
  const [teamRequest, setTeamRequest] = useState<{ botId: string; sessionId: string | null } | null>(null);
  const [agentDialogOpen, setAgentDialogOpen] = useState(false);
  const [delegatedOverlayOpen, setDelegatedOverlayOpen] = useState(false);
  useEffect(() => {
    const onChange = (event: Event) => setDelegatedOverlayOpen((event as CustomEvent).detail === true);
    window.addEventListener(DELEGATED_OVERLAY_EVENT, onChange);
    return () => window.removeEventListener(DELEGATED_OVERLAY_EVENT, onChange);
  }, []);
  const [quickCreateBusy, setQuickCreateBusy] = useState(false);
  const dockOpen = useShell((state) => state.dockOpen);
  const dockTab = useShell((state) => state.dockTab);
  const changesPage = useShell(state => state.changesPage);
  const dockWidth = useShell((state) => state.dockWidth);
  const dockMaximized = useShell((state) => state.dockMaximized);
  const setDockTab = useShell((state) => state.setDockTab);
  const setDockMaximized = useShell((state) => state.setDockMaximized);
  const shellRow = useRef<HTMLDivElement>(null);
  const sidebarFrame = useRef<HTMLDivElement>(null);
  // Opening or dismissing navigation should leave the current page and its focus guard intact.
  const navigationRef = useDialogPortalRef(() =>
    shellRow.current?.querySelector<HTMLElement>('[data-page-navigation="true"]') ?? null);
  const [narrowShell, setNarrowShell] = useState(() => typeof window !== "undefined" && window.innerWidth < 580);
  const [sidebarOverlay, setSidebarOverlay] = useState(false);
  const [toolsAvailableWidth, setToolsAvailableWidth] = useState(() => typeof window === "undefined" ? 936 : window.innerWidth - (window.innerWidth <= 980 ? 216 : 244));
  useLayoutEffect(() => {
    const row = shellRow.current;
    const sidebar = sidebarFrame.current;
    if (!row || !sidebar) return;
    const measure = () => {
      if (!row.clientWidth) return;
      setNarrowShell(row.clientWidth < 580);
      setToolsAvailableWidth(Math.max(0, row.clientWidth - sidebar.offsetWidth));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    observer.observe(sidebar);
    return () => observer.disconnect();
  }, []);
  const toolsLayout = dockLayout(toolsAvailableWidth, dockWidth, dockMaximized);
  const dockSplit = dockOpen && !toolsLayout.focused;
  const changesOpen = dockOpen && dockTab === "changes" && changesPage === "review" && view === "tasks";
  const [groupProjectPath, setGroupProjectPath] = useState<string | null>(null);
  const [browserRequest, setBrowserRequest] = useState<{ id: number; url: string }>();
  /** Git / 完整审阅页请求打开的文件；nonce 保证同一路径再次点击也能触发 */
  const [fileOpenRequest, setFileOpenRequest] = useState<{ path: string; nonce: number } | null>(null);
  const [quickOpenNonce, setQuickOpenNonce] = useState(0);
  const [groupName, setGroupName] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  // 群聊自带群列表，叠加项目列表时单独记住用户偏好。
  const [compactSidebar, setCompactSidebar] = useState(() => localStorage.getItem("myagent.desktop.compactSidebar") === "true");
  const [compactGroups, setCompactGroups] = useState(() => {
    const pref = localStorage.getItem("myagent.desktop.compactGroupSidebar");
    return pref === null ? window.innerWidth < 1180 : pref === "true";
  });
  const groupSidebar = view === "groups" && !panel;
  // Overlay navigation at high zoom without overwriting either desktop sidebar preference.
  const drawerOpen = narrowShell && sidebarOverlay;
  const compact = narrowShell ? !drawerOpen : groupSidebar ? compactGroups : compactSidebar;
  useLayoutEffect(() => setSidebarOverlay(false), [narrowShell, view, panel, searchOpen, settingsOpen, selectedId, botChatId]);
  useLayoutEffect(() => {
    if (drawerOpen) sidebarFrame.current?.querySelector<HTMLButtonElement>(".oc-sidebar-tools [aria-expanded]")?.focus();
  }, [drawerOpen]);
  const dismissDrawer = () => {
    setSidebarOverlay(false);
    requestAnimationFrame(() => sidebarFrame.current?.querySelector<HTMLButtonElement>(".oc-sidebar-tools [aria-expanded]")?.focus());
  };
  const toggleSidebar = () => {
    if (narrowShell) {
      if (drawerOpen) dismissDrawer();
      else setSidebarOverlay(true);
      return;
    }
    const key = groupSidebar ? "myagent.desktop.compactGroupSidebar" : "myagent.desktop.compactSidebar";
    localStorage.setItem(key, String(!compact));
    if (groupSidebar) setCompactGroups(!compact);
    else setCompactSidebar(!compact);
  };
  const [dockMenuOpen, setDockMenuOpen] = useState(false);
  // Capture the originating conversation at selection time. A background approval
  // or a different conversation must never expand an already-open confirmation.
  const [fullAccessRequest, setFullAccessRequest] = useState<{ resume?: ResumeOptions } | null>(null);
  const fullAccessConfirmOpen = fullAccessRequest !== null;
  const taskResume = view === "tasks" && selectedTask && ws.approvals.some(
    item => item.taskId === selectedTask.id && item.canResumeWithFullAccess
  ) ? { resumeTaskId: selectedTask.id } : undefined;
  const permissionSettingsReady = daemonSettings.connected && daemonSettings.ready === true;
  const canEditPermissions = permissionSettingsReady && !daemonSettings.loading && !daemonSettings.saving;
  useEffect(() => {
    setFullAccessRequest(null);
  }, [permissionSettingsReady, view, botChatId, selectedId, selectedTask?.round]);
  // Never inspect another editor at launch. The invitation only opens the wizard.
  const [migrationOpen, setMigrationOpen] = useState(false);
  const mayOfferMigration = useRef(canMigrateEditors && migrationOnboardingPending());
  const closeMigrationModal: ComponentProps<typeof MigrationModal>["onClose"] = useCallback((outcome) => {
    setMigrationOpen(false);
    if (outcome === "skipped" || outcome === "completed") finishMigrationOnboarding(outcome);
  }, []);
  const refreshMigratedProjects = useCallback(() => {
    void ws.refreshProjects().catch(() => undefined);
  }, [ws.refreshProjects]);
  /** 每次从外部打开设置都带递增序号，确保已在设置页时也能跳到目标分区 */
  const [settingsRoute, setSettingsRoute] = useState<{ section: SectionId; tab?: string; presetId?: string; nonce: number }>({ section: "account", nonce: 0 });
  /** 首次进入分屏工作区后常驻挂载：切走再切回不重启 PTY 会话 */
  const [shellMounted, setShellMounted] = useState(false);
  const [account, setAccount] = useState<AccountOverview | null>(null);
  const [nickname, setNickname] = useState(() => loadPrefs().nickname);
  /**
   * 待发送图片按会话草稿隔离（与文本草稿共用 promptDraftKey）：
   * 新对话上传的图片不会出现在老对话的输入框；切回原会话能看到自己未发送的图片。
   */
  const [attachmentDrafts, setAttachmentDrafts] = useState<Record<string, PendingAttachment[]>>({});
  const attachments = attachmentDrafts[promptDraftKey] ?? EMPTY_ATTACHMENTS;
  const writeAttachments = useCallback((key: string, updater: React.SetStateAction<PendingAttachment[]>) => {
    setAttachmentDrafts((prev) => {
      const current = prev[key] ?? EMPTY_ATTACHMENTS;
      const next = typeof updater === "function" ? updater(current) : updater;
      if (next === current) return prev;
      if (next.length === 0) {
        if (!(key in prev)) return prev;
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: next };
    });
  }, []);
  const setAttachments = useCallback(
    (updater: React.SetStateAction<PendingAttachment[]>) => writeAttachments(promptDraftKey, updater),
    [writeAttachments, promptDraftKey]
  );
  const [attaching, setAttaching] = useState(false);
  const attachmentInFlight = useRef(false);
  const chat = useChat(ws.connState === "open", undefined, { owner: session?.user.id, project: effectiveWorkspace });
  const collab = useCollab(ws.connState === "open");
  const syncTeam = useCallback(async () => {
    await Promise.all([collab.refreshBots(), collab.refreshGroups(), ws.refreshExperts(), ws.refreshModels(), ws.refreshProjects()]);
  }, [collab.refreshBots, collab.refreshGroups, ws.refreshExperts, ws.refreshModels, ws.refreshProjects]);
  const chatBot = collab.bots.find((bot) => bot.id === botChatId);
  const botChatVisible = view === "bot" && Boolean(chatBot);
  const contextProjectPath = (view === "bot" ? chatBot?.projectPath
    : view === "groups" ? groupProjectPath
    : effectiveWorkspace) || effectiveWorkspace;
  // 语音输入热键（全局）：识别结果通过事件注入当前输入框
  useVoiceInput(authenticated);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  useEffect(
    () => subscribeVoice((state, message) => setVoiceError(state === "error" ? message ?? "语音输入失败" : null)),
    []
  );
  const resolving = useRef(new Set<string>());
  const reviewTargets = useRef(new Map<string, (focus: boolean) => boolean>());
  const [approvalBusy, setApprovalBusy] = useState<Record<string, "approve" | "reject">>({});
  const [focusChangeFile, setFocusChangeFile] = useState<{ path: string; nonce: number } | null>(null);
  const [worktreeDiff, setWorktreeDiff] = useState<WorktreeDiffState>({ loading: false, data: null, error: null });
  const [worktreeBusy, setWorktreeBusy] = useState<"apply" | "discard" | null>(null);
  const [worktreeMessage, setWorktreeMessage] = useState<string | null>(null);
  /** 执行中追问排队后的提示（下一轮自动续跑） */
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  // The submitted position is only a receipt. The waiting bar owns live queue state.
  useEffect(() => daemonRpc.onEvent(event => {
    if (event.taskId !== selectedIdRef.current) return;
    if (event.type === "task.follow_up" || event.type === "task.finished" ||
        event.type === "task.round_recalled" || (event.type === "task.follow_ups_changed" && event.reason !== "created")) {
      setQueueNotice(null);
    }
  }), []);
  /** 手动唤起电脑操控可视化小窗的递增序号 */
  const [computerWindowNonce, setComputerWindowNonce] = useState(0);

  useEffect(() => {
    if (!mayOfferMigration.current || ws.connState !== "open" || !ws.tasksReady || migrationOpen) return;
    // Don't open an unsolicited dialog over an active or already-selected conversation.
    if (view !== "tasks" || selectedId || settingsOpen || panel || chat.streaming || chat.dispatching
        || ws.tasks.some(task => task.status === "running" || task.status === "queued" || task.status === "waiting_input")) {
      mayOfferMigration.current = false;
      return;
    }
    mayOfferMigration.current = false;
    setMigrationOpen(true);
  }, [ws.connState, ws.tasksReady, ws.tasks, migrationOpen, view, selectedId, settingsOpen, panel, chat.streaming, chat.dispatching]);

  /**
   * 侧栏未读状态：任务在用户不在该会话时跑完就记一个未读，点进会话即清除。
   * 只在任务视图下「正在看的会话」才算已读，看别页时跑完仍会保留提示。
   */
  const viewingTaskId = view === "tasks" && !panel && !settingsOpen ? selectedId : null;
  const unreadRef = useRef<TaskUnreadState | null>(null);
  const [unreadTaskIds, setUnreadTaskIds] = useState<ReadonlySet<string>>(() => new Set<string>());
  useEffect(() => {
    const prev = unreadRef.current ?? (unreadRef.current = emptyTaskUnreadState());
    const next = syncTaskUnread({ prev, tasks: ws.tasks, viewingTaskId });
    if (next === prev) return;
    unreadRef.current = next;
    setUnreadTaskIds(new Set(next.unread));
  }, [ws.tasks, viewingTaskId]);
  const recentUnfinishedTask = ws.tasks.find((task) => task.workspacePath === effectiveWorkspace
    && !task.workerId && task.worktreeState !== "discarded" && (task.status === "interrupted" || task.status === "failed"));
  const modelProject = selectedTask?.workspacePath ?? effectiveWorkspace;
  const { modelId: savedModelId, changed: modelChanged } = taskPickerChoice(modelChoices, modelProject, selectedId, selectedTask?.modelChoice);
  const modelId = selectedId ? savedModelId : availableDefault("task", savedModelId, ws.taskModels);
  const chooseModel = (id: string) => {
    setModelChoices(prev => {
      const next = selectedTask?.groupId || selectedTask?.workerId
        ? prev : withChoice(prev, projectModelKey(modelProject), id);
      return selectedId ? withChoice(next, "task:" + selectedId, id) : next;
    });
  };
  const detail = selectedId ? ws.details[selectedId] : undefined;
  const execution = useExecutionActivity(view === "tasks" ? selectedId : null, selectedTask ? [executionTask(selectedTask, detail)] : []);
  const executionTasks = useMemo(() => {
    const map = new Map<string, TaskSummary & ActivityTask>(ws.tasks.map((task) => [task.id, task]));
    for (const task of Object.values(ws.externalTasks)) {
      if (!map.has(task.id)) map.set(task.id, task);
    }
    for (const task of map.values()) {
      if (!task.workerId || task.status !== "running") continue;
      map.set(task.id, executionTask(task, ws.details[task.id]));
    }
    return map;
  }, [ws.tasks, ws.externalTasks, ws.details]);
  const taskRunning = selectedTask?.status === "running" || selectedTask?.status === "queued";
  const configuredFollowUp = daemonSettings.settings.followUp.mode;
  const followUpMode = selectedTask?.workerId && configuredFollowUp === "steer" ? "queue" : configuredFollowUp;

  const [reviewScope, setReviewScope] = useState<FileReviewScope | null>(null);
  const [editorEdit, setEditorEdit] = useState<{ owner: string; taskId: string } | null>(null);
  const reviewOwner = JSON.stringify([view, view === "tasks" ? promptDraftKey : reviewScope?.id ?? contextProjectPath,
    view === "bot" ? botChatId : null]);
  /** 审阅跟随当前对话。编辑器直接派发的改写另有任务 ID，仅在发起它的对话显示。 */
  const fileProposals = useMemo<FileProposal[]>(() => {
    const taskIds = new Set(view === "tasks" ? (selectedId ? [selectedId] : []) : reviewScope?.taskIds);
    if (editorEdit?.owner === reviewOwner) taskIds.add(editorEdit.taskId);
    return ws.approvals
      .filter((a) => taskIds.has(a.taskId) && a.actionType === "fs.writeFile" &&
        !a.payload.externalOutput && Boolean(a.payload.filePath))
      .map((a) => {
        const relPath = String(a.payload.filePath);
        const task = ws.tasks.find((t) => t.id === a.taskId) ?? ws.externalTasks[a.taskId];
        // Older hosts may omit the root. Use the task's isolated checkout when present.
        const root = a.payload.rootPath ?? task?.worktreePath ?? task?.workspacePath ?? workspace;
        return {
          approvalId: a.approvalId,
          taskId: a.taskId,
          root,
          relPath,
          filePath: isAbsolutePath(relPath) ? relPath : joinPath(root, relPath),
          summary: a.summary,
          unifiedDiff: a.payload.unifiedDiff ?? "",
          createdAt: a.createdAt
        };
      });
  }, [ws.approvals, ws.tasks, ws.externalTasks, workspace, view, selectedId, reviewScope, reviewOwner, editorEdit]);

  const recentWorkspaces = useMemo(() => {
    const set = new Set<string>();
    if (effectiveWorkspace) set.add(effectiveWorkspace);
    for (const t of ws.tasks) set.add(t.workspacePath);
    for (const project of ws.projects) set.add(project.path);
    return [...set].slice(0, 8);
  }, [ws.tasks, ws.projects, effectiveWorkspace]);

  useEffect(() => {
    if (view === "workspace") setShellMounted(true);
  }, [view]);

  /** Git / 完整审阅页：回到任务上下文，并在右侧文件面板打开目标文件 */
  const openFileInDock = useCallback((filePath: string) => {
    setDockTab("files");
    setFileOpenRequest((current) => ({ path: filePath, nonce: (current?.nonce ?? 0) + 1 }));
  }, [setDockTab]);

  const handleQuickOpenFile = useCallback(() => {
    setDockTab("files");
    setQuickOpenNonce((n) => n + 1);
  }, [setDockTab]);

  useEffect(() => {
    if (selectedId) void ws.ensureDetail(selectedId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  // 设置页「已归档会话」里恢复 / 删除后：侧栏任务与会话列表同步刷新
  useEffect(() => {
    const onArchived = () => {
      void ws.reload();
      void chat.refreshSessions();
    };
    window.addEventListener("myagent:archived-changed", onArchived);
    return () => window.removeEventListener("myagent:archived-changed", onArchived);
  }, [ws, chat]);

  const refreshAccount = useCallback(() => {
    daemonRpc
      .request<AccountOverview>("account.overview")
      .then(setAccount)
      .catch(() => setAccount(null));
  }, []);

  useEffect(() => {
    if (ws.connState === "open") {
      refreshAccount();
      void ws.refreshSkills(effectiveWorkspace || undefined);
    }
  }, [ws.connState, effectiveWorkspace, refreshAccount, ws.refreshSkills]);

  // 设置页 / 云账户变化：昵称、账户芯片、默认隔离即时同步
  useEffect(() => {
    const onPrefs = () => {
      const next = loadPrefs();
      setNickname(next.nickname);
      setDefaultWorkspace(String(next.defaultWorkspace ?? ""));
      if (!selectedId) {
        const stored = localStorage.getItem(ISOLATION_STORAGE_KEY);
        setIsolation(stored === "local" || stored === "worktree" ? stored : next.defaultIsolation);
      }
    };
    window.addEventListener("myagent:prefs-changed", onPrefs);
    return () => {
      window.removeEventListener("myagent:prefs-changed", onPrefs);
    };
  }, [selectedId]);

  // 自动展露预览（对齐 Codex 实时可见体验）：
  // 1) Agent 写盘触发 fs.changed(source="agent") → 仅由变更面板/文件树各自刷新内容，不自动展开右侧栏
  //    （右侧栏展开/收起只由用户手动操作控制，见 lib/dock-reveal.ts）；
  // 2) Agent 生成可预览产物 → 自动推入右侧「预览」画布（若已落盘到项目则直连文件支持实时编辑与热更新）。
  const autoRevealRef = useRef(daemonSettings.settings.artifacts.autoReveal);
  autoRevealRef.current = daemonSettings.settings.artifacts.autoReveal;
  useEffect(() => {
    if (ws.connState !== "open") return;
    return daemonRpc.onEvent((ev) => {
      if (!autoRevealRef.current) return;
      const type = String(ev.type ?? "");
      if (type === "fs.changed") {
        // 文件/工作区改动不再自动展开右侧栏：未打开时保持收起，已打开时保持原标签与打开状态
        if (handleAgentFileChange(ev, selectedIdRef.current)) return;
      }
      if (type === "task.artifact_created" && ev.taskId === selectedIdRef.current && ev.artifact) {
        const artifact = ev.artifact as AttachmentInfo;
        const previewMode = artifactPreviewMode(artifact);
        if (previewMode === "none") return;
        const kind: PreviewKind = previewMode === "svg-image" ? "svg" : previewMode;
        const language = attachmentFormat(artifact).toLowerCase();
        void (async () => {
          let text: string | null = null;
          let boundPath: string | undefined;
          let size = artifact.size;
          if (artifact.workspacePath) {
            try {
              const disk = await daemonRpc.request<FsReadResult>("fs.read", { path: artifact.workspacePath });
              if (!disk.binary) {
                text = disk.content;
                boundPath = artifact.workspacePath;
                size = disk.size;
              }
            } catch {
              /* 降级读取会话附件 */
            }
          }
          if (text === null) {
            try {
              const records = await daemonRpc.request<Array<{ id: string; name: string; dataUrl: string }>>("attachment.get", { ids: [artifact.id] });
              const record = records?.find((item) => item.id === artifact.id);
              const b64 = /^data:[^;,]+;base64,([A-Za-z0-9+/=]+)$/.exec(record?.dataUrl ?? "")?.[1];
              if (!b64) return;
              const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
              text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            } catch {
              return;
            }
          }
          if (selectedIdRef.current !== ev.taskId) return;
          usePreviewStore.getState().openPreview({
            title: artifact.name,
            kind,
            content: text,
            language,
            source: boundPath ? "file" : "artifact",
            filePath: boundPath,
            artifactId: boundPath ? undefined : artifact.id,
            mimeType: artifact.mimeType,
            size,
            readOnly: !boundPath,
            initialMode: isVisualPreviewKind(kind) ? "preview" : "code"
          });
        })();
      }
    });
  }, [ws.connState]);

  // 重连成功后强制按 seq 回放重建当前任务，补齐断线期间错过的事件
  useEffect(() => {
    if (ws.connState === "open" && selectedId) void ws.ensureDetail(selectedId, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.connState]);

  const refreshWorktreeDiff = useCallback(async () => {
    if (!selectedTask || selectedTask.isolation !== "worktree") return;
    setWorktreeDiff((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const data = await ws.fetchWorktreeDiff(selectedTask.id);
      setWorktreeDiff({ loading: false, data, error: null });
    } catch (err) {
      setWorktreeDiff({ loading: false, data: null, error: err instanceof Error ? err.message : String(err) });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTask?.id, selectedTask?.isolation]);

  // 打开面板 / 切换任务 / 工作树提交或应用后，自动拉取分支 Diff
  const wtChangedFiles = detail?.worktree?.changedFiles;
  const wtState = selectedTask?.worktreeState;
  useEffect(() => {
    setWorktreeDiff({ loading: false, data: null, error: null });
    setWorktreeMessage(null);
    if (changesOpen && selectedTask?.isolation === "worktree" && wtState !== "discarded") {
      void refreshWorktreeDiff();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changesOpen, selectedId, wtChangedFiles, wtState]);

  const handleSelect = (taskId: string) => {
    setSidebarOverlay(false);
    setInspectTaskId(null);
    setBotOrigin(undefined);
    const fromGroups = view === "groups";
    setView("tasks");
    setSelectedId(taskId);
    if (toolsLayout.narrow) useShell.getState().setDockOpen(false);
    if (useShell.getState().dockMaximized) setDockMaximized(false);
    setSubmitError(null);
    setQueueNotice(null);
    const mainTask = ws.tasks.find((t) => t.id === taskId);
    if (mainTask) {
      setReturnGroupId(null);
      setWorkspace(mainTask.workspacePath);
      return;
    }
    const existingExt = ws.externalTasks[taskId];
    const seed =
      existingExt ??
      buildGroupTaskSeed(taskId, {
        workers: collab.workers,
        groups: collab.groups,
        bots: collab.bots,
        groupStatuses: collab.statuses,
        groupMessages: collab.streams.getState().messages,
        fallbackWorkspacePath: groupProjectPath || effectiveWorkspace
      });
    setReturnGroupId(seed?.groupId ?? (fromGroups ? collab.groups[0]?.id ?? null : null));
    if (seed?.workspacePath) setWorkspace(seed.workspacePath);
    void ws.ensureTask(taskId, seed).then((loaded) => {
      if (!loaded || selectedIdRef.current !== taskId) return;
      if (loaded.workspacePath) setWorkspace(loaded.workspacePath);
      if (loaded.groupId) setReturnGroupId(loaded.groupId);
    });
  };

  const inspectTask = (taskId: string) => {
    setPanel(null);
    handleSelect(taskId);
    setInspectTaskId(taskId);
  };

  const openBotChat = (botId: string, options?: { kickoff?: boolean }) => {
    setPanel(null);
    setBotChatId(botId);
    if (options?.kickoff) setKickoffBotId(botId);
    setView("bot");
    if (toolsLayout.narrow) useShell.getState().setDockOpen(false);
    if (useShell.getState().dockMaximized) setDockMaximized(false);
  };

  const openTeam = (botId?: string) => {
    setManageBotId(botId);
    setPanel("experts");
  };

  const openBotSettings = (botId?: string) => {
    setManageBotId(botId);
    setPanel("bots");
  };

  const openBotTask = (taskId: string) => {
    setPanel(null);
    handleSelect(taskId);
    void ws.refreshTasks().catch(() => undefined);
  };

  /** 新建任务：恢复目标项目的独立草稿（侧栏入口、项目行 + 与 ⌘N 共用） */
  const startNewThread = useCallback((workspacePath?: string) => {
    setSidebarOverlay(false);
    if (typeof workspacePath === "string" && workspacePath.trim()) {
      const target = workspacePath.trim();
      setWorkspace(target);
      localStorage.setItem(WORKSPACE_STORAGE_KEY, target);
    }
    setView("tasks");
    setSelectedId(null);
    if (toolsLayout.narrow) useShell.getState().setDockOpen(false);
    if (useShell.getState().dockMaximized) setDockMaximized(false);
    setSubmitError(null);
    setQueueNotice(null);
  }, [toolsLayout.narrow, setDockMaximized]);

  /** 打开设置弹窗；section 指定从个人主页 / 侧栏直接落到某个分区 */
  const showSettings = useCallback((section: SectionId = "account", extra?: { tab?: string; presetId?: string }) => {
    setSettingsRoute((prev) => ({ section, tab: extra?.tab, presetId: extra?.presetId, nonce: prev.nonce + 1 }));
    setSettingsOpen(true);
  }, []);

  // 其他组件可通过事件打开指定设置分区（例如模型池里的「管理模型」或直达 MCP 配置卡片）
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<OpenSettingsDetail>).detail;
      showSettings(detail?.section ?? "account", { tab: detail?.tab, presetId: detail?.presetId });
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen);
  }, [showSettings]);

  // 设置页「打开内置浏览器」或 Agent browser.open 事件：关闭设置弹窗并打开右侧内置浏览器面板
  useEffect(() => {
    const openBrowser = (url?: string) => {
      setSettingsOpen(false);
      useShell.getState().openDockTab("browser");
      if (url) setBrowserRequest((prev) => ({ id: (prev?.id ?? 0) + 1, url }));
    };
    const onOpenBrowser = (event: Event) => {
      openBrowser((event as CustomEvent<{ url?: string }>).detail?.url);
    };
    window.addEventListener("myagent:open-browser", onOpenBrowser);
    // Hiding the dock keeps the page alive. Closing the tab discards its URL,
    // so opening a fresh browser cannot replay a previous agent navigation.
    const unsubscribeTab = useShell.subscribe((next, previous) => {
      if (previous.dockTabs.includes("browser") && !next.dockTabs.includes("browser")) setBrowserRequest(undefined);
    });
    const unsub = daemonRpc.onEvent((ev) => {
      if (ev.type === "browser.open_url" && typeof ev.url === "string" && ev.url) {
        openBrowser(ev.url);
      }
    });
    return () => {
      window.removeEventListener("myagent:open-browser", onOpenBrowser);
      unsubscribeTab();
      unsub();
    };
  }, []);

  const previewItemCount = usePreviewStore((s) => s.items.length);
  useEffect(() => {
    usePreviewStore.getState().setDockMounted(true);
    return () => usePreviewStore.getState().setDockMounted(false);
  }, []);

  // 内置浏览器 / 预览画布「批注」发送到任务输入框：写入批注文案，如携带截图则自动登记为图片附件
  useEffect(() => {
    const onAnnotate = (event: Event) => {
      const payload = (event as CustomEvent<BrowserAnnotationPayload>).detail;
      if (!payload?.note) return;
      const isPreviewNote = payload.url.startsWith("preview://");
      const snippet = isPreviewNote
        ? `[预览批注] ${payload.url.slice("preview://".length)}\n${payload.note}`
        : `[浏览器批注] ${payload.url}\n${payload.note}`;
      setView("tasks");
      setPrompt((prev) => (prev.trim() ? `${prev.trim()}\n\n${snippet}` : snippet));
      if (payload.screenshotDataUrl && ws.connState === "open") {
        if (attachmentInFlight.current || attachments.length >= MAX_COMPOSER_ATTACHMENTS) {
          setSubmitError("批注文字已添加；附件正在上传或已满，截图未添加。");
          return;
        }
        attachmentInFlight.current = true;
        setAttaching(true);
        // 上传回来时可能已经切走会话：固定写回调开始的会话草稿键
        const targetKey = promptDraftKey;
        void ws
          .uploadAttachment({
            name: `browser-annotation-${Date.now()}.png`,
            mimeType: "image/png",
            data: payload.screenshotDataUrl
          })
          .then((info) => {
            writeAttachments(targetKey, (prev) => [...prev, { ...info, kind: "image", dataURL: payload.screenshotDataUrl! }]);
          })
          .catch((err) => setSubmitError(err instanceof Error ? err.message : String(err)))
          .finally(() => { attachmentInFlight.current = false; setAttaching(false); });
      }
    };
    window.addEventListener(BROWSER_ANNOTATE_EVENT, onAnnotate);
    return () => window.removeEventListener(BROWSER_ANNOTATE_EVENT, onAnnotate);
  }, [ws, writeAttachments, promptDraftKey, attachments.length, setPrompt]);

  // 全局快捷键（可在设置页重绑定）：⌘, 打开设置；⌘N 新建任务；⌘⇧P 显示 / 隐藏宠物
  const canNavigate = authenticated && !removeTarget && !panel && !settingsOpen && !searchOpen && !migrationOpen
    && !quickCreateBotMode && !groupCreation && !delegatedOverlayOpen && !fullAccessConfirmOpen && !agentDialogOpen;
  const canUseNavigationShortcut = (event: KeyboardEvent) => canNavigate
    && !(event.target instanceof Element && event.target.closest(".monaco-editor, .xterm"))
    && !document.querySelector('[aria-modal="true"]:not([hidden])');
  useShortcuts({
    "app.sidebar": (event) => {
      if (!canUseNavigationShortcut(event)) return false;
      toggleSidebar();
      return true;
    },
    "app.search": (event) => {
      if (!canUseNavigationShortcut(event)) return false;
      setSearchOpen(true);
      return true;
    },
    "app.settings": () => {
      setSearchOpen(false);
      showSettings("general");
      return true;
    },
    "app.newTask": () => {
      setSearchOpen(false);
      startNewThread();
      return true;
    },
    "app.togglePet": () => {
      const prefs = loadPrefs();
      savePrefs({ ...prefs, petVisible: !prefs.petVisible });
      notifyPrefsChanged();
      return true;
    }
  }, authenticated && !migrationOpen && !removeTarget);

  /** 文件登记在引擎中，任务只引用附件 ID；只保留缩略图字节在输入框里。 */
  const handleAttach = useCallback(async (files: File[]) => {
    if (attachmentInFlight.current) return;
    attachmentInFlight.current = true;
    setAttaching(true);
    setSubmitError(null);
    const targetKey = promptDraftKey;
    try {
      const errors = await prepareComposerFiles(files, attachments.length, async (file) => {
        const info = await ws.uploadAttachment({ name: file.name, mimeType: file.mimeType, data: file.dataURL });
        return { ...info, kind: file.kind, dataURL: file.kind === "image" ? file.dataURL : undefined };
      }, (file) => writeAttachments(targetKey, (prev) => [...prev, file]));
      if (errors.length) setSubmitError(errors.join(" "));
    } finally {
      attachmentInFlight.current = false;
      setAttaching(false);
    }
  }, [ws.uploadAttachment, writeAttachments, promptDraftKey, attachments.length]);

  const handleWorkspaceChange = (primary: string, extra: string[]) => {
    // Commit the pair together so promoting a folder never drops the previous primary.
    const next = { primary, extra: uniqueFolders(extra).filter(path => path !== primary) };
    setWorkspace(primary);
    setFolders(next);
    localStorage.setItem(WORKSPACE_STORAGE_KEY, primary);
  };

  const handleIsolationChange = (v: "local" | "worktree") => {
    setIsolation(v);
    localStorage.setItem(ISOLATION_STORAGE_KEY, v);
  };

  const changePermission = (mode: SandboxMode, resume?: ResumeOptions, confirmed = false) => {
    if (!canEditPermissions) return;
    const { sandbox, approval } = daemonSettings.settings;
    const patch = permissionPresetPatch(mode, sandbox.mode, approval.policy, Boolean(resume));
    if (!patch) return;
    if (mode === "full-access" && !confirmed) {
      setFullAccessRequest({ resume });
      return;
    }
    void daemonSettings.update(patch, mode === "full-access" ? resume : undefined)
      .catch((err) => setSubmitError(err instanceof Error ? err.message : String(err)));
  };

  const changeApprovalPolicy = (policy: ApprovalPolicy) => {
    if (!canEditPermissions) return;
    void daemonSettings.update({ approval: { policy } })
      .catch((err) => setSubmitError(err instanceof Error ? err.message : String(err)));
  };

  const changeArtifactDeliveryMode = (deliveryMode: ArtifactDeliveryMode) => {
    if (!canEditPermissions) return;
    void daemonSettings.update({ artifacts: { deliveryMode } })
      .catch((err) => setSubmitError(err instanceof Error ? err.message : String(err)));
  };

  const conversationPermissions: ConversationPermissions = (scope, taskIds) => {
    const resume = conversationResumeOptions(scope, taskIds, ws.approvals);
    return {
      mode: daemonSettings.settings.sandbox.mode,
      approval: daemonSettings.settings.approval.policy,
      ready: permissionSettingsReady,
      disabled: !canEditPermissions,
      canResumeWithFullAccess: Boolean(resume),
      onChange: mode => changePermission(mode, resume),
      onPolicyChange: changeApprovalPolicy,
      onOpenApprovalSettings: () => showSettings("configuration")
    };
  };

  const enabledExperts = useMemo(() => ws.experts.filter((expert) => expert.enabled), [ws.experts]);

  const handleSubmit = useCallback(async (allowLocalExtraRoots: boolean) => {
    const rawText = prompt.trim() || (attachments.length > 0 ? "请阅读并分析附件，概括主要内容与关键发现。" : "");
    if (!rawText || submitting) return;
    if (selectedId && !selectedTask) {
      setSubmitError("会话尚未加载，请刷新后重试");
      return;
    }
    if (selectedTask && !draftMatchesReturn(promptDraftKey, returnAttemptId)) {
      setSubmitError(t("general.followUp.returnChanged"));
      return;
    }
    const inline = resolveInlineSummons(rawText, { bots: collab.bots, skills: ws.skills });
    const effectiveBotId = turnBotId || inline.bot?.id || undefined;
    const effectiveSkillIds = [...new Set([...turnSkillIds, ...inline.skills.map((skill) => skill.id)])];
    const effectiveExpertId = effectiveBotId ? undefined : expertId || undefined;
    const text = inline.bot || inline.skills.length > 0 ? inline.cleanedText : rawText;
    setSubmitting(true);
    setSubmitError(null);
    setQueueNotice(null);
    const attachmentIds = attachments.map((a) => a.id);
    if (attachments.length > 0) {
      seedAttachmentPreviews(attachments);
    }
    const selection = {
      expertId: effectiveExpertId,
      botId: effectiveBotId,
      skillIds: effectiveSkillIds,
      ...taskRouteRequest({
        modelId, hasModelDirectory: ws.taskModels !== null, followUp: Boolean(selectedTask),
        changed: modelChanged, summoned: Boolean(effectiveBotId)
      }),
      attachmentIds
    };
    try {
      if (selectedTask) {
        // 同任务追问保留历史上下文与原工作目录，执行时机由引擎按当前设置选择。
        const result = await ws.followUp(selectedTask.id, text, {
          ...selection,
          artifactDeliveryMode: daemonSettings.settings.artifacts.deliveryMode
        });
        if (modelChanged && !result.queued && ws.taskModels !== null) {
          // The acknowledged round now owns this choice. Preserve later picker edits.
          const key = "task:" + selectedTask.id;
          setModelChoices(prev => prev.get(key) === modelId ? withChoice(prev, key, null) : prev);
        }
        if (activeDraftKey.current === promptDraftKey) {
          if (result.steered) setQueueNotice(t("general.followUp.steering"));
          else if (result.queued) setQueueNotice(t("general.followUp.queued", { position: result.position ?? 1 }));
        }
      } else {
        // 没有项目时由引擎分配任务专用目录，不把界面默认的工作树选项传给非 Git 目录。
        if (effectiveWorkspace) localStorage.setItem(WORKSPACE_STORAGE_KEY, effectiveWorkspace);
        const taskId = await ws.startTask({
          prompt: text,
          workspace: effectiveWorkspace,
          ...selection,
          isolation: effectiveWorkspace ? isolation : undefined,
          artifactDeliveryMode: effectiveWorkspace ? daemonSettings.settings.artifacts.deliveryMode : undefined,
          attachmentIds,
          extraRoots: effectiveWorkspace ? extraRoots : [],
          allowLocalExtraRoots
        });
        if (activeDraftKey.current === promptDraftKey) setSelectedId(taskId);
      }
      if (loadDraft(promptDraftKey) === prompt) clearDraft(promptDraftKey);
      refreshPrompt(n => n + 1);
      updateSummons({ turnBotId: "", turnSkillIds: [] });
      setAttachments(current => current.filter(file => !attachmentIds.includes(file.id)));
    } catch (err) {
      if (activeDraftKey.current !== promptDraftKey) return;
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }, [prompt, promptDraftKey, selectedId, updateSummons, returnAttemptId, t, attachments, submitting, selectedTask, effectiveWorkspace, extraRoots, expertId, turnBotId, turnSkillIds, collab.bots, ws, modelId, modelChanged, isolation, daemonSettings.settings.artifacts.deliveryMode, setAttachments]);

  const handleQuickFollowUp = useCallback(async (nextPrompt: string) => {
    const text = nextPrompt.trim();
    if (!text || submitting || !selectedTask || ws.connState !== "open") return;
    if (!draftMatchesReturn(promptDraftKey, returnAttemptId)) {
      setSubmitError(t("general.followUp.returnChanged"));
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    setQueueNotice(null);
    try {
      const result = await ws.followUp(selectedTask.id, text, {
        expertId: expertId || undefined,
        ...taskRouteRequest({
          modelId, hasModelDirectory: ws.taskModels !== null, followUp: true,
          changed: modelChanged, summoned: false
        }),
        attachmentIds: []
      });
      if (modelChanged && !result.queued && ws.taskModels !== null) {
        const key = "task:" + selectedTask.id;
        setModelChoices(prev => prev.get(key) === modelId ? withChoice(prev, key, null) : prev);
      }
      if (activeDraftKey.current === promptDraftKey) {
        if (result.steered) setQueueNotice(t("general.followUp.steering"));
        else if (result.queued) setQueueNotice(t("general.followUp.queued", { position: result.position ?? 1 }));
      }
    } catch (err) {
      if (activeDraftKey.current !== promptDraftKey) return;
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }, [submitting, selectedTask, ws, promptDraftKey, returnAttemptId, t, expertId, modelId, modelChanged]);

  const handleFillFollowUp = useCallback((nextPrompt: string) => {
    setPrompt(nextPrompt);
    requestAnimationFrame(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>(".oc-task-footer textarea");
      textarea?.focus();
      if (textarea) textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    });
  }, [setPrompt]);

  /** 编辑器「AI 改写」：把选中代码 + 指令派发成任务，模型走任务输入框同一份模型池 */
  const handleEditorEdit = useCallback(
    async ({ root, prompt: instruction, modelId: editorModelId }: { root: string; prompt: string; modelId: string }) => {
      const text = instruction.trim();
      if (!text) throw new Error("请先描述要改什么");
      if (!root.trim()) throw new Error("请先在编辑器左侧打开一个项目目录");
      const modelChoice: TaskModelChoice | undefined = ws.taskModels === null
        ? undefined
        : editorModelId ? { mode: "manual", modelId: editorModelId } : { mode: "auto" };
      const taskId = await ws.startTask({
        prompt: text,
        workspace: root.trim(),
        // 编辑器就在这些文件上操作：本地目录执行，写盘仍走 fs.writeFile 审批 → 回到编辑器 diff 审阅
        isolation: "local",
        modelChoice,
        preferredModelId: ws.taskModels === null && editorModelId ? editorModelId : undefined,
        attachmentIds: []
      });
      setEditorEdit({ owner: reviewOwner, taskId });
      return { taskId };
    },
    [ws, reviewOwner]
  );

  const handleStop = useCallback(async () => {
    if (!selectedTask) return;
    try {
      await ws.cancelTask(selectedTask.id);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    }
  }, [selectedTask, ws]);

  const handleResolve = useCallback(
    async (
      approvalId: string,
      approved: boolean,
      content?: string,
      feedback?: string,
      inline = false,
      scope?: "conversation" | "server-readonly" | "tool" | "permanent-readonly" | "permanent-tool"
    ) => {
      if (resolving.current.has(approvalId)) return false;
      resolving.current.add(approvalId);
      setApprovalBusy((prev) => ({ ...prev, [approvalId]: approved ? "approve" : "reject" }));
      try {
        await ws.resolveApproval(approvalId, approved, content, feedback, scope);
        return true;
      } catch (err) {
        if (!inline) setSubmitError(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        resolving.current.delete(approvalId);
        setApprovalBusy((prev) => {
          const next = { ...prev };
          delete next[approvalId];
          return next;
        });
      }
    },
    [ws]
  );

  /** 把文件 / 任务变更送进工作区的分屏里，并切到工作区视图 */
  const openInShell = useCallback((init: PaneInit) => {
    // 设置页「默认终端位置」决定往哪边分屏：右侧 = row，底部 = column
    const direction = loadPrefs().terminalPosition === "right" ? "row" : "column";
    useShell.getState().openInSplit(init, direction);
    useShell.getState().setDockOpen(false);
    setShellMounted(true);
    setView("workspace");
  }, []);

  /** 并行工作树：一次派发多条隔离任务（各自独立 worktree + 分支，超出并发上限自动排队） */
  const handleDispatchWorktrees = useCallback(
    async (jobs: DispatchJob[]) => {
      const failed: string[] = [];
      let started = 0;
      await Promise.all(
        jobs.map(async (job) => {
          try {
            await ws.startTask({
              prompt: job.prompt,
              workspace: job.workspace,
              expertId: job.expertId,
              modelChoice: job.modelChoice,
              isolation: "worktree",
              attachmentIds: []
            });
            started++;
          } catch (err) {
            failed.push(err instanceof Error ? err.message : String(err));
          }
        })
      );
      return { started, failed };
    },
    [ws]
  );

  const handleApplyWorktree = useCallback(async () => {
    if (!selectedTask || worktreeBusy) return;
    setWorktreeBusy("apply");
    setWorktreeMessage(null);
    try {
      const res = await ws.applyWorktree(selectedTask.id);
      setWorktreeMessage(res.message);
    } catch (err) {
      setWorktreeDiff((prev) => ({ ...prev, error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setWorktreeBusy(null);
    }
  }, [selectedTask, worktreeBusy, ws]);

  const handleDiscardWorktree = useCallback(async () => {
    if (!selectedTask || worktreeBusy) return;
    setWorktreeBusy("discard");
    setWorktreeMessage(null);
    try {
      await ws.discardWorktree(selectedTask.id);
      setWorktreeDiff({ loading: false, data: null, error: null });
    } catch (err) {
      setWorktreeDiff((prev) => ({ ...prev, error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setWorktreeBusy(null);
    }
  }, [selectedTask, worktreeBusy, ws]);

  const handleRefresh = useCallback(() => {
    void ws.reload();
    if (selectedId) {
      if (!ws.tasks.some((t) => t.id === selectedId)) void ws.ensureTask(selectedId);
      void ws.ensureDetail(selectedId, true);
    }
    if (changesOpen) void refreshWorktreeDiff();
  }, [ws, selectedId, changesOpen, refreshWorktreeDiff]);

  const prediction = useMemo(() =>
    (selectedId && !selectedTask) || ws.approvals.some(a => a.taskId === selectedId)
      ? null : taskPrediction(selectedTask, detail),
    [selectedId, selectedTask, detail, ws.approvals, lang]);

  const taskRoot = selectedTask && (detail?.worktree?.state ?? selectedTask.worktreeState) !== "discarded"
    ? detail?.worktree?.worktreePath || selectedTask.worktreePath || selectedTask.workspacePath : "";
  const taskExtras = selectedTask ? selectedTask.extraRoots ?? NO_EXTRA_ROOTS : extraRoots;
  const composer = (
    <Composer
      prediction={prediction}
      value={prompt}
      onChange={setPrompt}
      onSubmit={(confirmed) => void handleSubmit(confirmed)}
      submitting={submitting}
      disabled={ws.connState !== "open"}
      placeholder={
        selectedTask
          ? taskRunning
            ? t(`general.followUp.placeholder.${followUpMode}`)
            : "继续任务…（/ 召唤 Skill · @ 召唤 Bot）"
          : "描述任务…（/ 召唤 Skill · @ 召唤 Bot）"
      }
      workspace={selectedTask ? taskRoot : effectiveWorkspace}
      onWorkspaceChange={handleWorkspaceChange}
      onRegisterProject={(p, name) => ws.addProject(p, name)}
      extraRoots={taskExtras}
      recentWorkspaces={recentWorkspaces}
      experts={enabledExperts}
      expertId={expertId}
      onExpertChange={expertId => updateSummons({ expertId })}
      bots={collab.bots}
      turnBotId={turnBotId}
      onTurnBotChange={turnBotId => updateSummons({ turnBotId })}
      skills={ws.skills}
      turnSkillIds={turnSkillIds}
      onTurnSkillsChange={turnSkillIds => updateSummons({ turnSkillIds })}
      onRefreshSkills={() => void ws.refreshSkills(effectiveWorkspace || undefined)}
      models={ws.models}
      taskModels={ws.taskModels}
      modelId={taskPickerDisplay(modelId, modelChanged, selectedTask?.pinnedModelId, ws.taskModels)}
      modelName={selectedTask?.modelName}
      onModelChange={chooseModel}
      onManageModels={() => setPanel("models")}
      mode={selectedTask ? "followUp" : "new"}
      taskId={selectedId}
      isolation={selectedTask ? selectedTask.isolation ?? "local" : isolation}
      onIsolationChange={handleIsolationChange}
      artifactDeliveryMode={daemonSettings.settings.artifacts.deliveryMode}
      onArtifactDeliveryModeChange={changeArtifactDeliveryMode}
      sandboxMode={daemonSettings.settings.sandbox.mode}
      approvalPolicy={daemonSettings.settings.approval.policy}
      permissionSettingsReady={permissionSettingsReady}
      canResumeWithFullAccess={Boolean(taskResume)}
      permissionSettingsBusy={Boolean(daemonSettings.loading || daemonSettings.saving)}
      onSandboxModeChange={mode => changePermission(mode, taskResume)}
      onApprovalPolicyChange={changeApprovalPolicy}
      onOpenApprovalSettings={() => showSettings("configuration")}
      branchName={selectedTask?.branchName}
      running={Boolean(taskRunning)}
      onStop={() => void handleStop()}
      queueWhileRunning={followUpMode !== "interrupt"}
      attachments={attachments}
      attaching={attaching}
      onAttach={(files) => void handleAttach(files)}
      onRemoveAttachment={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
      dockOpen={dockSplit}
    />
  );

  const errorBanner = (submitError || ws.error) && (
    <div role="alert" className="mb-2 w-full rounded-[10px] bg-red-bg px-3.5 py-2 text-xs text-red">
      {submitError ?? ws.error}
    </div>
  );

  const composerBlock = (
    <>
      {errorBanner}
      {queueNotice && taskRunning && (
        <div className="mb-2 w-full rounded-[10px] bg-subtle px-3.5 py-2 text-xs text-fg-muted">
          {queueNotice}
        </div>
      )}
      {composer}
    </>
  );

  const renderExecution = (
    task: TaskSummary, open: boolean, onClose: () => void, focus?: ExecutionFocus,
    onInspect?: InspectWorkflow, onMinimize?: () => void
  ) => (
    <FloatingExecutionPanel
      key={`${task.id}:${task.round ?? 1}`}
      open={open}
      onClose={onClose}
      onInspect={onInspect}
      onMinimize={onMinimize}
      task={task}
      detail={ws.details[task.id]}
      experts={ws.experts}
      pendingApprovals={ws.approvals.filter((item) => item.taskId === task.id)}
      approvalBusy={approvalBusy}
      onResolve={(id, approved, feedback) => void handleResolve(id, approved, undefined, feedback)}
      onOpenChanges={selectedId === task.id && view === "tasks" ? () => { onClose(); setDockTab("changes"); } : undefined}
      onOpenComputerWindow={selectedId === task.id && view === "tasks" ? () => {
        onClose();
        setComputerWindowNonce((n) => n + 1);
      } : undefined}
      focusNodeRequest={focus}
      onReplyToTask={task.status === "waiting_input" ? () => {
        onClose();
        if (selectedId !== task.id || view !== "tasks") handleSelect(task.id);
      } : undefined}
    />
  );
  const loadChatExecution = useCallback((taskId: string) => { void ws.ensureDetail(taskId, true); }, [ws.ensureDetail]);
  const renderChatExecution = (message: ChatMessageView, open: boolean, onClose: () => void,
    onInspect?: InspectWorkflow, onMinimize?: () => void, focus?: ExecutionFocus) => {
    const task = message.task;
    if (!task || task.status === "unknown") return null;
    const known = executionTasks.get(task.id);
    return renderExecution(known ?? {
      id: task.id, prompt: message.content || "Agent 任务", workspacePath: "",
      status: task.status === "waiting_approval" ? "running" : task.status,
      createdAt: message.createdAt, updatedAt: message.createdAt
    }, open, onClose, focus, onInspect, onMinimize);
  };

  const memoryManager = {
    memories: ws.memories, projects: ws.projects, bots: collab.bots,
    connected: ws.connState === "open", ready: ws.memoriesReady, loadError: ws.memoryError,
    policy: ws.memoryPolicy, identityVersion: ws.memoryScopeVersion, currentProject: modelProject,
    onPreviewClear: ws.previewClearMemories, onClear: ws.clearMemories,
    onRefresh: ws.refreshMemories, onAdd: ws.addMemory, onUpdate: ws.updateMemory, onDelete: ws.deleteMemory
  };

  const dockVisible = authenticated && dockOpen;
  const focusedTools = dockVisible && toolsLayout.focused;
  const primaryHidden = focusedTools || view === "workspace";
  const dockTask = view === "tasks" ? selectedTask : null;
  const taskFiles = useTaskFiles(dockTask, dockTask ? detail : undefined);
  // A saved task inspector has no content on the new-task screen. Do not
  // close other tools or discard any mounted tab when changing views.
  useLayoutEffect(() => {
    if (!dockTask && ws.tasksReady) useShell.getState().hideTaskSummary();
  }, [dockTask?.id, ws.tasksReady]);
  const dockTaskId = dockTask?.id;
  const dockApprovalMatches = useMemo(
    () => (dockTaskId ? ws.approvals.filter((approval) => approval.taskId === dockTaskId) : EMPTY_APPROVALS),
    [dockTaskId, ws.approvals]
  );
  // 流式期间 ws.approvals 可能被整体替换：筛选结果逐项引用相同时沿用上一份，
  // 保证传给 TaskThread / TurnSection 的 pendingApprovals 引用稳定
  const dockApprovalsRef = useRef<ApprovalItem[]>(EMPTY_APPROVALS);
  if (!sameItemRefs(dockApprovalsRef.current, dockApprovalMatches)) dockApprovalsRef.current = dockApprovalMatches;
  const dockPendingApprovals = dockApprovalsRef.current;
  const previewOpen = execution.mode === "activity" &&
    (execution.minimized || (!dockPendingApprovals.length && dockTask?.status !== "waiting_input"));
  const openConversationView = (next: "chat" | "groups") => {
    if (toolsLayout.narrow) useShell.getState().setDockOpen(false);
    if (useShell.getState().dockMaximized) setDockMaximized(false);
    setView(next);
  };

  const openGroupConversation = (id: string, taskId?: string, quoteResult = false) => {
    setPanel(null);
    setGroupCreation(null);
    setReturnGroupId(id);
    setGroupRequest({ id, taskId, quoteResult });
    openConversationView("groups");
  };

  const showWorkspace = () => {
    setShellMounted(true);
    useShell.getState().setDockOpen(false);
    setView("workspace");
  };
  const page = panel === "platform" ? "models" : panel || view;
  const pageName = page === "groups" ? groupName || t("nav.groups")
    : page === "chat" ? t("nav.chat") : page === "workspace" ? t("nav.workspace")
    : page === "bot" && chatBot ? chatBot.name : page === "experts" || page === "bots" ? t("nav.experts")
    : page === "models" ? t("nav.models") : page === "plugins" ? t("nav.plugins") : page === "memory" ? t("nav.memory")
    : selectedTask ? displayTaskTitle(selectedTask) : t("nav.newTask");
  const destinations = (): Destination[] => {
    const routes: [string, () => void][] = [
      [t("nav.newTask"), () => startNewThread()], [t("nav.chat"), () => openConversationView("chat")],
      [t("nav.groups"), () => openConversationView("groups")], [t("nav.experts"), () => openTeam()],
      [t("nav.workspace"), showWorkspace], [t("nav.models"), () => setPanel("models")],
      [t("nav.plugins"), () => setPanel("plugins")], [t("nav.memory"), () => setPanel("memory")],
      [t("nav.settings"), () => showSettings("general")]
    ];
    return [
      ...routes.map(([name, run]) => ({ id: "page:" + name, name, section: lang === "en" ? "Page" : "页面", run })),
      ...ws.tasks.map(task => ({ id: "task:" + task.id, name: displayTaskTitle(task), hint: baseName(task.workspacePath),
        section: lang === "en" ? "Task" : "任务", run: () => handleSelect(task.id) })),
      ...ws.projects.map(project => ({ id: "project:" + project.path, name: project.name || baseName(project.path),
        hint: project.path, section: t("nav.projects"), run: () => startNewThread(project.path) })),
      ...collab.bots.map(bot => ({ id: "bot:" + bot.id, name: bot.name, section: "Bot", run: () => openBotChat(bot.id) }))
    ];
  };

  return (
    <DelegatedOverlayAllowed.Provider value={authenticated}>
    <DecisionContext.Provider value={{
      reviewTargets: reviewTargets.current,
      details: ws.details, approvals: ws.approvals, connected: ws.connState === "open",
      approvalsReady: ws.approvalsReady, busy: approvalBusy, ensureDetail: ws.ensureDetail,
      refresh: async taskId => {
        await Promise.allSettled([ws.refreshTasks(), ws.ensureDetail(taskId, true), ws.refreshApprovals()]);
      },
      resolve: (id, approved, feedback, scope) => handleResolve(id, approved, undefined, feedback, true, scope)
    }}>
    <ProjectNavigation.Provider value={setActivityPath}>
    <GroupShareContext.Provider value={setShare}>
    <ComputerUseContext.Provider value={{
      details: ws.details, approvals: ws.approvals, connected: ws.connState === "open",
      busy: approvalBusy, resolve: handleResolve, cancel: ws.cancelTask, ensureDetail: ws.ensureDetail
    }}>
    <div ref={shellRow} data-compact={compact} className="oc-desktop flex h-full min-h-0 overflow-hidden"
      onClickCapture={event => {
        // A destination can be replaced directly only when its editor isn't guarding a draft.
        if (panel && (event.target as Element).closest(".oc-sidebar button:not(.oc-navigation-trigger), .oc-toolbar button") &&
          shellRow.current?.querySelector('[data-page-navigation="true"]')) setPanel(null);
      }}>
      {ws.connState === "open" && panel !== "models" && panel !== "platform" && <PlatformNotice key={session?.user.id} openModels={() => setPanel("platform")} />}
      {authenticated && ws.connState === "open" && <TaskNotices key={`notices:${session?.user.id}`}
        tasks={executionTasks} settings={daemonSettings.settings.notifications} onOpen={inspectTask} />}
      {drawerOpen && <button type="button" className="oc-sidebar-scrim" tabIndex={-1}
        aria-label={lang === "en" ? "Close sidebar" : "收起侧边栏"} onClick={dismissDrawer} />}
      <div ref={sidebarFrame} className="oc-sidebar-frame flex h-full shrink-0" data-narrow={narrowShell || undefined} data-overlay={drawerOpen || undefined}
        onKeyDown={event => {
          if (drawerOpen && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing &&
            !(event.target as Element).closest('[role="dialog"], [role="menu"], [role="listbox"], input, textarea')) {
            event.preventDefault();
            event.stopPropagation();
            dismissDrawer();
          }
        }}>
      <Sidebar
        navigationRef={navigationRef}
        compact={compact}
        onToggleCompact={toggleSidebar}
        onSearch={() => setSearchOpen(true)}
        activePage={page}
        pendingGroups={collab.groups.reduce((count, group) =>
          count + (collab.gates[group.id]?.filter(gate => gate?.status === "pending").length ?? 0), 0)}
        onWorkspace={showWorkspace}
        tasks={ws.tasks}
        approvals={ws.approvals}
        projects={ws.projects}
        selectedId={viewingTaskId}
        unreadTaskIds={unreadTaskIds}
        onSelect={handleSelect}
        onInspect={inspectTask}
        onArchiveTask={(taskId) => {
          void daemonRpc
            .request("task.archive", { taskId })
            .then(() => {
              if (selectedId === taskId) startNewThread();
              void ws.refreshTasks();
              window.dispatchEvent(new CustomEvent("myagent:archived-changed"));
            })
            .catch((err) => setSubmitError(err instanceof Error ? err.message : String(err)));
        }}
        onProjectActivity={setActivityPath}
        onNewThread={startNewThread}
        onOpenExperts={() => openTeam()}
        onOpenModels={() => setPanel("models")}
        onOpenChat={() => openConversationView("chat")}
        sessions={chat.sessions}
        activeSessionId={page === "chat" ? chat.activeId : null}
        onOpenSession={id => {
          setSidebarOverlay(false);
          setConversation({ botId: null, id });
          openConversationView("chat");
        }}
        onOpenGroups={() => openConversationView("groups")}
        onNewGroup={() => {
          setGroupCreation({ botId: botChatVisible && botChatId ? botChatId : undefined });
          openConversationView("groups");
        }}
        onOpenBots={() => openBotSettings()}
        onQuickCreateBot={(mode) => {
          setQuickCreateBotMode(mode);
          void collab.refreshBotTemplates().catch(() => undefined);
        }}
        bots={collab.bots}
        activeBotId={botChatVisible ? botChatId : null}
        onOpenBot={openBotChat}
        onOpenPlugins={() => setPanel("plugins")}
        onOpenMemory={() => setPanel("memory")}
        onOpenSettings={showSettings}
        onAddProject={(p, name) => ws.addProject(p, name)}
        onRequestRemoveProject={setRemoveTarget}
        onOpenProjectArchive={(path) => setProjectArchive({ path })}
        chatActive={page === "chat"}
        groupsActive={page === "groups"}
        connState={ws.connState}
        accountName={session?.user.displayName || session?.user.email || session?.user.phone || "云端账户"}
        nickname={nickname}
      />
      </div>

      <div className="oc-panes flex min-h-0 min-w-0 flex-1" inert={drawerOpen}>
      <div className={focusedTools ? "hidden" : "oc-stage flex min-h-0 min-w-0 flex-1 flex-col"}>
        {!dockTask && (
          <DesktopToolbar
            project={page === "groups" && groupName ? t("nav.groups")
              : page === "tasks" || page === "workspace" ? baseName(contextProjectPath) : undefined}
            title={pageName}
            actions={contextProjectPath ? (
              <OpenInEditorMenu path={contextProjectPath} connected={ws.connState === "open"} />
            ) : undefined}
          />
        )}
      <div
        className={`${primaryHidden || botChatVisible ? "hidden" : "flex"} relative min-h-0 min-w-0 flex-1 flex-col`}
        hidden={primaryHidden || botChatVisible}
        data-tools-primary
        aria-hidden={primaryHidden || botChatVisible ? true : undefined}
        data-titlebar-inset="pane"
        data-tauri-drag-region
      >
      {view === "groups" ? (
        <DeferredWorkspaceView>
          <GroupModelNames models={ws.taskModels}>
            <GroupChatView
              key={groupViewScope}
              accountKey={groupViewScope}
              initialGroupId={returnGroupId}
              request={groupRequest}
              onRequestHandled={() => setGroupRequest(undefined)}
              collab={collab}
              skills={ws.skills}
              onRefreshSkills={() => void ws.refreshSkills(effectiveWorkspace || undefined)}
              creation={groupCreation}
              setCreation={setGroupCreation}
              projects={ws.projects}
              onAddProject={(p, name) => ws.addProject(p, name)}
              approvals={ws.approvals}
              approvalBusy={approvalBusy}
              onResolve={(id, approved) => void handleResolve(id, approved)}
              onOpenTask={handleSelect}
              onOpenGitCenter={() => useShell.getState().openDockTab("git")}
              disabled={ws.connState !== "open"}
              dockOpen={dockSplit}
              onGroupNameChange={setGroupName}
              onProjectPathChange={setGroupProjectPath}
              onFileReviewScope={setReviewScope}
              permissions={conversationPermissions}
            />
          </GroupModelNames>
        </DeferredWorkspaceView>
      ) : view === "chat" ? (
        <DeferredWorkspaceView>
          <ChatView
            chat={chat}
            onFileReviewScope={setReviewScope}
            sessionRequest={conversation?.botId === null ? conversation : undefined}
            onSessionHandled={() => setConversation(undefined)}
            onOpenTeam={openTeam}
            teamRequest={teamRequest}
            onTeamRequestHandled={() => setTeamRequest(null)}
            agentProfiles={{ create: collab.createBot, update: collab.updateBot, onModalChange: setAgentDialogOpen }}
            models={ws.models}
            taskModels={ws.taskModels}
            experts={enabledExperts}
            bots={collab.bots}
            skills={ws.skills}
            onRefreshSkills={() => void ws.refreshSkills(effectiveWorkspace || undefined)}
            workspacePath={effectiveWorkspace}
            disabled={ws.connState !== "open"}
            dockOpen={dockSplit}
            onInspectExecution={loadChatExecution}
            renderExecution={renderChatExecution}
            executionTasks={executionTasks}
            permissions={conversationPermissions}
          />
        </DeferredWorkspaceView>
      ) : selectedTask ? (() => {
        const taskGroupId = selectedTask.groupId ?? (ws.tasks.some((t) => t.id === selectedTask.id) ? null : returnGroupId);
        const originGroup = taskGroupId ? collab.groups.find((g) => g.id === taskGroupId) : undefined;
        const originBot = selectedTask.botId ? collab.bots.find((b) => b.id === selectedTask.botId) : undefined;
        const canBackToGroup = Boolean(taskGroupId);
        const closedGroupTask = selectedTask.groupId && selectedTask.workerId && !returnAttemptId &&
          (selectedTask.workerReleased || collab.workers.some(w => w.id === selectedTask.workerId && w.state === "released"));
        const origin = botOrigin?.taskId === selectedTask.id && botOrigin.botId === chatBot?.id ? botOrigin : undefined;
        return (
        <TaskThread
          onInspected={inspectTaskId === selectedTask.id ? () => setInspectTaskId(null) : undefined}
          files={taskFiles}
          key={selectedTask.id}
          task={selectedTask}
          detail={detail}
          experts={ws.experts}
          pendingApprovals={dockPendingApprovals}
          approvalBusy={approvalBusy}
          onResolve={(id, approved, feedback) => void handleResolve(id, approved, undefined, feedback)}
          onRefresh={handleRefresh}
          onOpenWeb={() => window.open(WEB_WORKBENCH_URL, "_blank", "noreferrer")}
          changesOpen={dockSplit}
          memoryDisabled={ws.connState !== "open"}
          backLabel={canBackToGroup ? (originGroup ? `返回 ${originGroup.name}` : "返回群聊") : origin ? `返回 ${chatBot?.name} 私聊` : undefined}
          onBack={taskGroupId ? () => openGroupConversation(taskGroupId, selectedTask.id) : origin ? () => {
            openBotChat(origin.botId);
            setConversation({ botId: origin.botId, id: origin.sessionId });
          } : undefined}
          sourceLabel={canBackToGroup ? (originBot ? `群聊协作 · ${originBot.name}` : "群聊协作") : undefined}
          onOpenChanges={(filePath?: string) => {
            if (filePath) setFocusChangeFile({ path: filePath, nonce: Date.now() });
            setDockTab("changes");
          }}
          onOpenFiles={() => {
            setDockTab("files");
          }}
          toolbar={taskRoot ? (
            <OpenInEditorMenu
              path={taskRoot}
              isWorktree={selectedTask.isolation === "worktree"}
              connected={ws.connState === "open"}
            />
          ) : undefined}
          onDiscardWorktree={selectedTask.isolation === "worktree" ? () => void handleDiscardWorktree() : undefined}
          onEditPrompt={async (newPrompt: string, attachmentIds: string[], round: number) => {
            // 覆盖指定轮次：daemon 删除该轮及之后的事件后按同一轮重新执行。
            await daemonRpc.request("task.editTurn", {
              taskId: selectedTask.id,
              expectedRound: selectedTask.round ?? 1,
              lastSeq: detail?.lastSeq,
              round,
              prompt: newPrompt,
              attachmentIds
            });
            // The mutation has committed. A read failure must not invite another execution.
            void Promise.all([ws.ensureDetail(selectedTask.id, true), ws.refreshTasks()])
              .catch(() => setSubmitError("编辑已提交，刷新历史失败，请重新打开对话"));
          }}
          onSendFollowUp={!closedGroupTask ? handleQuickFollowUp : undefined}
          onFillFollowUp={!closedGroupTask ? handleFillFollowUp : undefined}
          followUpDisabled={ws.connState !== "open" || submitting}
          retryChoice={modelChanged && ws.taskModels !== null
            ? modelId ? { mode: "manual", modelId } : { mode: "auto" }
            : undefined}
          computerWindowNonce={computerWindowNonce}
          executionOpen={execution.mode === "board"}
          executionPanel={renderExecution(selectedTask, execution.mode === "board" || previewOpen, execution.close, execution.focus,
            previewOpen ? (id, target) => execution.inspect(selectedTask.id, id, target) : undefined, execution.minimize)}
          onToggleExecution={() => execution.toggle(selectedTask.id)}
          onOpenExecution={(nodeId) => execution.inspect(selectedTask.id, nodeId)}
          composer={closedGroupTask && taskGroupId ? (
            <div className="flex flex-wrap items-center gap-2 rounded-xl bg-subtle px-3 py-2 text-xs">
              <span className="mr-auto text-fg-muted">本次群任务已结束。回群后可引用公开结果继续讨论。</span>
              {prompt.trim() && <CopyButton text={prompt} label="复制任务草稿" className="px-2 py-1" />}
              <button type="button" className="oc-button oc-button--primary" disabled={ws.connState !== "open"}
                onClick={() => openGroupConversation(taskGroupId, selectedTask.id, true)}>回群追问</button>
            </div>
          ) : composerBlock}
        />
        );
      })() : (
        <NewThread composer={composerBlock}
          onSuggest={text => {
            setPrompt(previous => previous ? previous + "\n" + text : text);
            requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".oc-home textarea")?.focus());
          }} recentTask={recentUnfinishedTask} onResume={handleSelect} dockOpen={dockSplit} />
      )}
      </div>

      {chatBot && (
        <div
          className={botChatVisible && !primaryHidden ? "flex min-h-0 min-w-0 flex-1" : "hidden"}
          hidden={!botChatVisible || primaryHidden}
          data-tools-primary
          data-titlebar-inset="pane"
          data-tauri-drag-region
        >
          <DeferredWorkspaceView>
            <BotChatView
              key={chatBot.id}
              onFileReviewScope={botChatVisible ? setReviewScope : undefined}
              sessionRequest={conversation?.botId === chatBot.id ? conversation : undefined}
              onSessionHandled={() => setConversation(undefined)}
              bot={chatBot}
              dockOpen={dockSplit}
              visible={botChatVisible && !primaryHidden && !panel && !quickCreateBotMode}
              autoKickoff={kickoffBotId === chatBot.id}
              onKickoffConsumed={() => setKickoffBotId((cur) => (cur === chatBot.id ? null : cur))}
              projects={ws.projects}
              models={ws.models}
              taskModels={ws.taskModels}
              bots={collab.bots}
              skills={ws.skills}
              onRefreshSkills={() => void ws.refreshSkills(chatBot.projectPath || effectiveWorkspace || undefined)}
              automations={collab.automations.filter((a) => a.botId === chatBot.id)}
              botRuns={collab.botRuns.filter((r) => r.botId === chatBot.id)}
              disabled={ws.connState !== "open"}
              onOpenTeam={openTeam}
              onManage={() => openBotSettings(chatBot.id)}
              onOpenTask={(id, sessionId) => {
                openBotTask(id);
                if (sessionId) setBotOrigin({ taskId: id, botId: chatBot.id, sessionId });
              }}
              onInspectExecution={loadChatExecution}
              renderExecution={renderChatExecution}
              executionTasks={executionTasks}
              onUpdateBotModel={async (botId, preferredModelId, reasoningEffort) => {
                await collab.updateBot(botId, { preferredModelId, reasoningEffort });
              }}
              onRunAutomation={async (automationId) => {
                await collab.runAutomation(automationId);
              }}
              permissions={conversationPermissions}
            />
          </DeferredWorkspaceView>
        </div>
      )}

      {/* 工作区常驻挂载：切走再切回不重启 PTY 会话 */}
      {shellMounted && (
        <div
          className={view === "workspace" && !focusedTools ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}
          hidden={view !== "workspace" || focusedTools}
          data-tools-primary
          data-titlebar-inset="pane"
          data-tauri-drag-region
        >
          <div className="min-h-0 flex-1">
            <DeferredWorkspaceView>
              <ShellWorkspace onBack={() => setView("tasks")} defaultCwd={contextProjectPath} connected={ws.connState === "open"} tasks={ws.tasks} visible={authenticated && view === "workspace" && !focusedTools} />
            </DeferredWorkspaceView>
          </div>
        </div>
      )}



      {panel === "experts" && (
        <DeferredWorkspaceView onClose={() => setPanel(null)}>
          <AgentTeamPanel
            initialMemberId={manageBotId}
            onCreateFrom={mode => {
              setQuickCreateBotMode(mode);
              if (mode === "templates") void collab.refreshBotTemplates().catch(() => undefined);
            }}
            bots={collab.bots}
            profiles={{ create: collab.createBot, update: collab.updateBot }}
            groups={collab.groups}
            models={ws.models}
            taskModels={ws.taskModels}
            projects={ws.projects}
            chatProject={chat.activeId ? chat.activeProjectPath ?? "" : effectiveWorkspace}
            chatBusy={chat.loadingHistory || chat.dispatching || chat.streaming}
            onSync={syncTeam}
            onUseAgent={botId => {
              setTeamRequest({ botId, sessionId: chat.activeId });
              setPanel(null);
              openConversationView("chat");
            }}
            onChat={openBotChat}
            onManage={openBotSettings}
            experts={ws.experts}
            connected={ws.connState === "open"}
            onClose={() => setPanel(null)}
            onRefresh={ws.refreshExperts}
            onSave={ws.saveExpert}
            onDelete={ws.deleteExpert}
            onSetEnabled={ws.setExpertEnabled}
            onDuplicate={ws.duplicateExpert}
            onResetBuiltin={ws.resetBuiltinExpert}
            onExport={ws.exportExperts}
            onImport={ws.importExperts}
          />
        </DeferredWorkspaceView>
      )}
      {(panel === "models" || panel === "platform") && (
        <DeferredWorkspaceView onClose={() => setPanel(null)}>
          <ModelsModal
            initialTab={panel === "platform" ? "platform" : "catalog"}
            models={ws.models}
            taskModels={ws.taskModels}
            snapshot={ws.modelSnapshot}
            hiddenIds={daemonSettings.settings.models.hiddenIds}
            connected={ws.connState === "open"}
            onAddPersonal={ws.addPersonalModel}
            onUpdatePersonal={ws.updatePersonalModel}
            onAddEndpoint={ws.addModelEndpoint}
            onDeleteEndpoint={ws.deleteModelEndpoint}
            onProbeEndpoint={ws.probeModelEndpoint}
            onUnimportLocal={ws.unimportLocalModel}
            onLoadRemoteModels={ws.loadRemoteModels}
            onToggle={ws.toggleModel}
            onUpdateHiddenIds={
              daemonSettings.ready !== false
                ? async (hiddenIds) => {
                    await daemonSettings.update({ models: { hiddenIds } });
                    await ws.refreshModels();
                  }
                : undefined
            }
            onOpenPlugins={() => setPanel("plugins")}
            onClose={() => setPanel(null)}
            onRefresh={ws.refreshModels}
          />
        </DeferredWorkspaceView>
      )}
      {panel === "plugins" && (
        <DeferredWorkspaceView onClose={() => setPanel(null)}>
          <PluginsPanel
            connected={ws.connState === "open"}
            plugins={ws.plugins}
            onClose={() => setPanel(null)}
            onRefresh={ws.refreshPlugins}
            onInstall={(source) => ws.installPlugin(source)}
            onUninstall={(id) => ws.uninstallPlugin(id)}
          />
        </DeferredWorkspaceView>
      )}
      {panel === "memory" && (
        <DeferredWorkspaceView onClose={() => setPanel(null)}>
          <MemoryPanel
            {...memoryManager}
            onClose={() => setPanel(null)}
            onOpenSettings={() => {
              setPanel(null);
              showSettings("personalization");
            }}
          />
        </DeferredWorkspaceView>
      )}
      {panel === "bots" && (
        <DeferredWorkspaceView onClose={() => setPanel(null)}>
          <BotsPanel
            bots={collab.bots}
            automations={collab.automations}
            botRuns={collab.botRuns}
            projects={ws.projects}
            experts={ws.experts}
            models={ws.models}
            taskModels={ws.taskModels}
            collab={collab}
            initialBotId={manageBotId}
            onBack={openTeam}
            onClose={() => setPanel(null)}
            onRefresh={async () => {
              await Promise.all([collab.refreshBots(), collab.refreshAutomations(), collab.refreshBotRuns(), ws.refreshModels(), ws.refreshExperts()]);
            }}
            onOpenChat={openBotChat}
            onOpenTask={openBotTask}
          />
        </DeferredWorkspaceView>
      )}

      {quickCreateBotMode && (
        <DeferredWorkspaceView onClose={() => setQuickCreateBotMode(null)}>
          <BotQuickCreateModal
            open
            templates={collab.botTemplates}
            loadingTemplates={false}
            initialMode={quickCreateBotMode}
            experts={ws.experts}
            models={ws.models}
            taskModels={ws.taskModels}
            projects={ws.projects}
            existingBots={collab.bots}
            busy={quickCreateBusy}
            onCancel={() => setQuickCreateBotMode(null)}
            onSubmit={async (input, options) => {
              setQuickCreateBusy(true);
              try {
                const bot = await collab.createBot(input);
                // 本机导入已触发 models.updated，首次对话无需等待云端目录刷新。
                setQuickCreateBotMode(null);
                if (options.startFirstRun) openBotChat(bot.id, { kickoff: true });
                else openBotChat(bot.id);
              } catch (err) {
                setSubmitError(err instanceof Error ? err.message : String(err));
              } finally {
                setQuickCreateBusy(false);
              }
            }}
            onImport={async (input, options) => {
              setQuickCreateBusy(true);
              try {
                const bot = await collab.importBotBundle(input);
                setQuickCreateBotMode(null);
                if (options.startFirstRun) openBotChat(bot.id, { kickoff: true });
                else openBotChat(bot.id);
              } catch (err) {
                setSubmitError(err instanceof Error ? err.message : String(err));
              } finally {
                setQuickCreateBusy(false);
              }
            }}
          />
        </DeferredWorkspaceView>
      )}

      </div>
      <RightDock
        layout={toolsLayout}
        hasTask={Boolean(dockTask)}
        filesBadge={fileProposals.length}
        previewBadge={previewItemCount || undefined}
        changesBadge={dockPendingApprovals.length}
        onQuickOpenFile={handleQuickOpenFile}
        onMenuOpenChange={setDockMenuOpen}
        previewPane={
          <DeferredWorkspaceView>
            <PreviewPane
              visible={dockVisible && dockTab === "preview"}
              connected={ws.connState === "open"}
              projectPath={dockTask && taskRoot ? taskRoot : contextProjectPath}
              onOpenInFiles={openFileInDock}
            />
          </DeferredWorkspaceView>
        }
        summaryPane={
          <TaskSummaryPane
            files={taskFiles}
            needsApproval={dockPendingApprovals.length > 0}
            approvalPolicy={permissionSettingsReady ? t(approvalLabelKey[daemonSettings.settings.approval.policy]) : undefined}
            onOpenChanges={() => setDockTab("changes")}
            task={dockTask}
            detail={dockTask ? detail : undefined}
            experts={ws.experts}
            fileProposals={dockTask ? fileProposals : []}
            worktreeDiff={dockTask ? worktreeDiff : { loading: false, data: null, error: null }}
            workspacePath={contextProjectPath}
            onOpenFile={openFileInDock}
            onOpenFilesTab={() => setDockTab("files")}
          />
        }
        filesPane={
          <DeferredWorkspaceView>
            <FilesView
              hidden={false}
              docked={!toolsLayout.focused}
              visible={dockVisible && dockTab === "files"}
              openRequest={fileOpenRequest}
              quickOpenNonce={quickOpenNonce}
              projects={ws.projects}
              disabled={ws.connState !== "open"}
              proposals={fileProposals}
              resolving={approvalBusy}
              onResolveProposal={(id, approved, content, feedback) => void handleResolve(id, approved, content, feedback)}
              onOpenInSplit={(path) => openInShell({ kind: "editor", filePath: path })}
              onExpand={() => setDockMaximized(true)}
              defaultRoot={dockTask && taskRoot ? taskRoot : contextProjectPath}
              taskRoots={view === "tasks" ? taskExtras : undefined}
              models={ws.models}
              taskModels={ws.taskModels}
              onDispatchEdit={handleEditorEdit}
              getEditProgress={(taskId) => rewriteProgress(
                ws.tasks.find(task => task.id === taskId)?.status, ws.details[taskId],
                ws.approvals.some(item => item.taskId === taskId)
              )}
              onManageModels={() => setPanel("models")}
              onOpenTask={handleSelect}
            />
          </DeferredWorkspaceView>
        }
        changesPane={
          dockTask ? (
            <div className="flex h-full min-h-0 flex-col">
              <div className="min-h-0 flex-1">
                <DeferredWorkspaceView>
                  <TaskChangesView
                    task={dockTask}
                    worktreePathOverride={detail?.worktree?.worktreePath}
                    baseRefOverride={detail?.worktree?.baseRef}
                    compact={!toolsLayout.focused}
                    connected={ws.connState === "open"}
                    active={dockVisible && dockTab === "changes" && changesPage === "review"}
                    focusFileRequest={focusChangeFile}
                    onExpand={() => setDockMaximized(true)}
                    onFollowUp={async (taskId, prompt) => {
                      await ws.followUp(taskId, prompt, { attachmentIds: [] });
                    }}
                    onOpenFile={openFileInDock}
                    onApply={handleApplyWorktree}
                    onDiscard={handleDiscardWorktree}
                    worktreeBusy={worktreeBusy}
                    worktreeMessage={worktreeMessage}
                  />
                </DeferredWorkspaceView>
              </div>
              {dockPendingApprovals.length > 0 && (
                <div className="max-h-[34%] shrink-0 overflow-y-auto border-t border-line p-2">
                  <div className="px-1 pb-1 text-[11px] font-medium text-fg-muted">
                    待处理审批 · {dockPendingApprovals.length}
                  </div>
                  <DeferredWorkspaceView>
                    <ChangesPanel
                      approvalsOnly
                      task={dockTask}
                      detail={detail}
                      pendingApprovals={dockPendingApprovals}
                      approvalBusy={approvalBusy}
                      onResolve={(id, approved, feedback) => void handleResolve(id, approved, undefined, feedback)}
                      worktreeDiff={worktreeDiff}
                      onRefreshDiff={() => void refreshWorktreeDiff()}
                      onApply={() => void handleApplyWorktree()}
                      onDiscard={() => void handleDiscardWorktree()}
                      worktreeBusy={worktreeBusy}
                      worktreeMessage={worktreeMessage}
                    />
                  </DeferredWorkspaceView>
                </div>
              )}
            </div>
          ) : (
            <DeferredWorkspaceView>
              <ProjectChangesView
                defaultPath={contextProjectPath}
                active={dockVisible && dockTab === "changes" && changesPage === "review"}
                connected={ws.connState === "open"}
                projects={ws.projects}
                tasks={ws.tasks}
                onFollowUp={async (taskId, prompt) => { await ws.followUp(taskId, prompt, { attachmentIds: [] }); }}
                onOpenFile={openFileInDock}
              />
            </DeferredWorkspaceView>
          )
        }
        terminalPane={<DeferredWorkspaceView><DockTerminalPane cwd={contextProjectPath} connected={ws.connState === "open"} /></DeferredWorkspaceView>}
        browserPane={<DeferredWorkspaceView><DockBrowserPane navigationRequest={browserRequest} overlayOpen={!authenticated || Boolean(removeTarget) || searchOpen || delegatedOverlayOpen || agentDialogOpen || dockMenuOpen || Boolean(panel) || Boolean(quickCreateBotMode) || Boolean(groupCreation) || settingsOpen || migrationOpen || fullAccessConfirmOpen} /></DeferredWorkspaceView>}
        gitPane={
          <DeferredWorkspaceView>
            <GitPanel
              connected={ws.connState === "open"}
              projects={ws.projects}
              tasks={ws.tasks}
              selectedTaskId={dockTask?.id ?? null}
              defaultPath={contextProjectPath}
              active={dockVisible && dockTab === "changes" && changesPage === "git"}
              onSelectTask={id => { handleSelect(id); setDockTab("changes"); }}
              compact={!toolsLayout.focused}
              expanded={dockMaximized}
              onFollowUp={async (taskId, prompt) => {
                await ws.followUp(taskId, prompt, { attachmentIds: [] });
              }}
              onOpenFile={openFileInDock}
            />
          </DeferredWorkspaceView>
        }
        worktreesPane={
          <DeferredWorkspaceView>
            <WorktreesView
              tasks={ws.tasks}
              details={ws.details}
              projects={ws.projects}
              taskModels={ws.taskModels}
              experts={ws.experts}
              connected={ws.connState === "open"}
              onDispatch={handleDispatchWorktrees}
              onOpenTask={(taskId, openChanges) => {
                handleSelect(taskId);
                if (openChanges) setDockTab("changes");
              }}
              onApply={async (taskId) => {
                await ws.applyWorktree(taskId);
              }}
              onDiscard={async (taskId) => {
                await ws.discardWorktree(taskId);
              }}
              onCancel={async (taskId) => {
                await ws.cancelTask(taskId);
              }}
              onEnsureDetail={(taskId) => void ws.ensureDetail(taskId)}
            />
          </DeferredWorkspaceView>
        }
      />
      </div>
      {searchOpen && authenticated && <DesktopSearch items={destinations()} onClose={() => setSearchOpen(false)} />}
      {settingsOpen && (
        <DeferredWorkspaceView onClose={() => setSettingsOpen(false)}>
          <SettingsShell
            connected={ws.connState === "open"}
            daemon={daemonSettings}
            memoryManager={memoryManager}
            onOpenProjectArchive={() => setProjectArchive({ path: "" })}
            onMigrationChanged={refreshMigratedProjects}
            onOpenMigratedProject={(path) => {
              setSettingsOpen(false);
              startNewThread(path);
            }}
            overview={account}
            session={session}
            initialSection={settingsRoute.section}
            initialTab={settingsRoute.tab}
            initialPresetId={settingsRoute.presetId}
            routeNonce={settingsRoute.nonce}
            onSectionChange={(section) => setSettingsRoute((prev) => ({ ...prev, section }))}
            onBack={() => setSettingsOpen(false)}
            onRefreshLocal={refreshAccount}
            onManageModels={() => {
              setSettingsOpen(false);
              setPanel("models");
            }}
            onLogout={() => {
              setSettingsOpen(false);
              onLogout();
            }}
            onOpenWeb={() => window.open(WEB_WORKBENCH_URL, "_blank", "noreferrer")}
          />
        </DeferredWorkspaceView>
      )}

      {activityPath && <ProjectActivity projectPath={activityPath} bots={collab.bots} groups={collab.groups}
        onClose={() => setActivityPath(undefined)} onOpen={item => {
          setActivityPath(undefined);
          setPanel(null);
          if (item.kind === "group") openGroupConversation(item.id);
          else if (item.kind === "task") {
            handleSelect(item.id);
            setReturnGroupId(item.groupId);
          } else {
            setWorkspace(activityPath);
            setKickoffBotId(null);
            setConversation({ id: item.id, botId: item.botId });
            if (item.botId) openBotChat(item.botId);
            else openConversationView("chat");
          }
        }} />}
      {share && <GroupShareDialog draft={share} groups={collab.groups} bots={collab.bots}
        onClose={() => setShare(undefined)} onSent={id => { setShare(undefined); openGroupConversation(id); }}
        onCreate={() => {
          setGroupCreation({ projectPath: share.projectPath, botId: botChatVisible ? chatBot?.id : undefined });
          setShare(undefined);
          openConversationView("groups");
        }} />}
      {authenticated && removeTarget && <ProjectRemoveDialog project={removeTarget} projects={ws.projects} connected={ws.connState === "open"}
        onClose={() => setRemoveTarget(null)} onConfirm={ws.removeProject} />}
      {projectArchive && <DeferredWorkspaceView onClose={() => setProjectArchive(null)}><ProjectArchiveDialog projects={ws.projects}
        initialProjectPath={projectArchive.path} connected={ws.connState === "open"}
        onClose={() => setProjectArchive(null)} /></DeferredWorkspaceView>}

      <PetOverlay tasks={ws.tasks} />

      {authenticated && <RemoteComputerApproval />}

      {migrationOpen && <DeferredWorkspaceView onClose={() => setMigrationOpen(false)}>
        <MigrationModal
          open={migrationOpen}
          connected={ws.connState === "open"}
          onClose={closeMigrationModal}
          onChanged={refreshMigratedProjects}
          onOpenProject={startNewThread}
          onOpenArchive={() => setProjectArchive({ path: "" })}
        />
      </DeferredWorkspaceView>}

      {authenticated && <McpReview />}
      <FullAccessConfirmDialog
        open={fullAccessConfirmOpen && permissionSettingsReady}
        resumeCurrentTask={Boolean(fullAccessRequest?.resume)}
        policy={daemonSettings.settings.approval.policy}
        confirmDisabled={!canEditPermissions}
        onCancel={() => setFullAccessRequest(null)}
        onConfirm={() => {
          if (!canEditPermissions) return;
          setFullAccessRequest(null);
          changePermission("full-access", fullAccessRequest?.resume, true);
        }}
      />

      {voiceError && (
        <div
          className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-full border border-red/30 bg-red-bg px-3 py-1.5 text-xs text-red"
          role="status"
        >
          {voiceError}
        </div>
      )}
    </div>
    </ComputerUseContext.Provider>
    </GroupShareContext.Provider>
    </ProjectNavigation.Provider>
    </DecisionContext.Provider>
    </DelegatedOverlayAllowed.Provider>
  );
}
