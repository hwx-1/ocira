import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PanelRightOpen } from "lucide-react";
import type { CloudSession, MigrationScanResult, SandboxMode, TaskModelChoice } from "@myagent/protocol-sdk";
import { useWorkspace } from "../hooks/useWorkspace";
import { useChat } from "../hooks/useChat";
import { useCollab } from "../hooks/useCollab";
import { useDaemonSettings } from "../hooks/useDaemonSettings";
import { useDesktopNotifications } from "../hooks/useDesktopNotifications";
import { t } from "../lib/i18n";
import { Sidebar } from "./Sidebar";
import { RightDock } from "./RightDock";
import { TaskSummaryPane } from "./TaskSummaryPane";
import { AgentVisualBoard } from "./visual/AgentVisualBoard";
import { buildTaskVisualOverview, suggestVisualDockWidth } from "./visual/agent-visual-model";
import { ComputerUseMiniWindow } from "./visual/ComputerUseMiniWindow";
import { TaskThread } from "./TaskThread";
import { NewThread } from "./NewThread";
import { BotChatView, ChatView } from "./ChatView";
import { GroupChatView } from "./GroupChatView";
// 编辑器（Monaco ~3MB）按需加载：只有第一次进「编辑器」才拉产物，不拖慢启动
const FilesView = lazy(() => import("./FilesView").then((m) => ({ default: m.FilesView })));
import { OPEN_SETTINGS_EVENT, SettingsShell, type OpenSettingsDetail } from "./settings/SettingsShell";
import type { SectionId } from "./settings/registry";
import { ChangesPanel, type WorktreeDiffState } from "./ChangesPanel";
import { ShellWorkspace } from "./shell/ShellWorkspace";
import { DockBrowserPane, DockTerminalPane } from "./DockToolPanes";
import { WorktreesView, type DispatchJob } from "./worktrees/WorktreesView";
import { GitPanel } from "./git/GitPanel";
import { TaskChangesView } from "./changes/TaskChangesView";
import { useShell, type PaneInit } from "../store/shell";
import { Composer, type PendingAttachment } from "./Composer";
import { FullAccessConfirmDialog } from "./FullAccessConfirmDialog";
import { MIGRATION_PROMPTED_KEY, MigrationModal, countUnimported } from "./MigrationWizard";
import { ExpertsPanel, MemoryPanel, ModelsPanel, PluginsPanel } from "./LibraryPanels";
import { BotsPanel } from "./BotsPanel";
import { BotQuickCreateModal } from "./BotCreateFlow";
import { loadCloudSession, loadOverviewCache } from "../lib/cloud-client";
import { BROWSER_ANNOTATE_EVENT, type BrowserAnnotationPayload } from "../lib/browser";
import { loadPrefs, notifyPrefsChanged, savePrefs } from "../lib/prefs";
import { resolveInlineSummons } from "../lib/summon-invocation";
import { seedAttachmentPreviews } from "../lib/attachment-cache";
import { clearDraft, loadDraft, saveDraft } from "../lib/draft-store";
import { formatCount, isAbsolutePath, isSystemNodeId, joinPath, type AccountOverview, type FileProposal } from "../lib/workspace-types";
import { emptyTaskUnreadState, syncTaskUnread, type TaskUnreadState } from "../lib/task-activity";
import { daemonRpc } from "../lib/daemon-rpc";
import { useShortcuts } from "../lib/shortcuts";
import { useVoiceInput } from "../hooks/useVoiceInput";
import { subscribeVoice } from "../lib/voice";
import { PetOverlay } from "./PetOverlay";

const WORKSPACE_STORAGE_KEY = "myagent.desktop.workspace";
const EXTRA_ROOTS_STORAGE_KEY = "myagent.desktop.extraRoots";
const ISOLATION_STORAGE_KEY = "myagent.desktop.isolation";
const WEB_WORKBENCH_URL = "https://app.hwxzi.top";

/** 空附件常量：保证「没有待发送图片」时引用稳定，避免多余重渲染 */
const EMPTY_ATTACHMENTS: PendingAttachment[] = [];

/** 读取持久化的附加根（多根工作区），脏数据一律回落为空数组 */
function loadExtraRoots(): string[] {
  try {
    const raw = localStorage.getItem(EXTRA_ROOTS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string" && p.trim().length > 0) : [];
  } catch {
    return [];
  }
}

/** 左下角账户芯片：显示云账户状态 */
function computeChip(): string {
  const session = loadCloudSession();
  if (!session) return "云账户";
  return "无限使用";
}

interface WorkspaceProps {
  session: CloudSession | null;
  busy: boolean;
  onLogout: () => void;
}

/** 登录后的 Codex 式工作台：左侧任务线程 + 中央对话流（支持同任务续跑）+ 右侧变更面板 */
export function Workspace({ session, busy, onLogout }: WorkspaceProps) {
  const ws = useWorkspace(true);
  // 权限档位同时显示在 Composer；设置页复用同一份状态，避免两处各读一份
  const daemonSettings = useDaemonSettings(ws.connState === "open");
  useDesktopNotifications(daemonSettings.connected && ws.connState === "open", daemonSettings.settings.notifications);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const promptDraftKey = selectedId ? `task:${selectedId}` : "task:new";
  const [prompt, setPromptState] = useState(() => loadDraft("task:new"));
  const setPrompt = useCallback(
    (next: React.SetStateAction<string>) => {
      setPromptState((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        saveDraft(promptDraftKey, value);
        return value;
      });
    },
    [promptDraftKey]
  );
  useEffect(() => {
    setPromptState(loadDraft(promptDraftKey));
  }, [promptDraftKey]);
  const [workspace, setWorkspace] = useState(() => localStorage.getItem(WORKSPACE_STORAGE_KEY) ?? "");
  /** 附加根（多根工作区）：与主目录共同访问的其它本机文件夹，各自独立 Git 仓库 */
  const [extraRoots, setExtraRoots] = useState<string[]>(loadExtraRoots);
  /** 设置页「项目外任务目录」：未选项目时任务落到这里（留空则由引擎兜底到主目录） */
  const [defaultWorkspace, setDefaultWorkspace] = useState(() => String(loadPrefs().defaultWorkspace ?? ""));
  const effectiveWorkspace = String(workspace ?? "").trim() || String(defaultWorkspace ?? "").trim();
  const [isolation, setIsolation] = useState<"local" | "worktree">(
    () => (localStorage.getItem(ISOLATION_STORAGE_KEY) === "local" ? "local" : "worktree")
  );
  const [expertId, setExpertId] = useState("");
  const [turnBotId, setTurnBotId] = useState("");
  const [turnSkillIds, setTurnSkillIds] = useState<string[]>([]);
  const [modelDraft, setModelDraft] = useState<{ taskId: string | null; modelId: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [panel, setPanel] = useState<"experts" | "models" | "plugins" | "memory" | "bots" | null>(null);
  const [view, setView] = useState<"tasks" | "chat" | "bot" | "groups" | "workspace" | "worktrees" | "git" | "changes">("tasks");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [botChatId, setBotChatId] = useState<string | null>(null);
  const [kickoffBotId, setKickoffBotId] = useState<string | null>(null);
  const [manageBotId, setManageBotId] = useState<string | undefined>(undefined);
  const [quickCreateBotMode, setQuickCreateBotMode] = useState<"blank" | "templates" | "import" | null>(null);
  const [groupCreation, setGroupCreation] = useState<{ botId?: string } | null>(null);
  const [quickCreateBusy, setQuickCreateBusy] = useState(false);
  const dockOpen = useShell((state) => state.dockOpen);
  const dockTab = useShell((state) => state.dockTab);
  const dockMaximized = useShell((state) => state.dockMaximized);
  const setDockOpen = useShell((state) => state.setDockOpen);
  const setDockTab = useShell((state) => state.setDockTab);
  const setDockMaximized = useShell((state) => state.setDockMaximized);
  const setDockWidth = useShell((state) => state.setDockWidth);
  const changesOpen = dockOpen && dockTab === "changes";
  /** 右侧「编程视图」标签处于打开且激活状态，即任务线程的执行视图 */
  const visualActive = dockOpen && dockTab === "visual";
  /** 从对话流点击阶段节点时，让右侧执行视图聚焦到对应节点 */
  const [visualFocus, setVisualFocus] = useState<{ nodeId: string; nonce: number } | null>(null);
  /** Git / 完整审阅页请求打开的文件；nonce 保证同一路径再次点击也能触发 */
  const [fileOpenRequest, setFileOpenRequest] = useState<{ path: string; nonce: number } | null>(null);
  const [quickOpenNonce, setQuickOpenNonce] = useState(0);
  const [dockMenuOpen, setDockMenuOpen] = useState(false);
  const [fullAccessConfirmOpen, setFullAccessConfirmOpen] = useState(false);
  const [migrationScan, setMigrationScan] = useState<MigrationScanResult | null>(null);
  const [migrationOpen, setMigrationOpen] = useState(false);
  const migrationCheckedRef = useRef(false);

  // 登录后自动扫描一次已安装的外部 AI 工具（Codex / Claude Code / Trae / Cursor / Skills）
  useEffect(() => {
    if (ws.connState !== "open" || migrationCheckedRef.current) return;
    migrationCheckedRef.current = true;
    try {
      if (localStorage.getItem(MIGRATION_PROMPTED_KEY)) return;
    } catch {
      /* noop */
    }
    let cancelled = false;
    void daemonRpc
      .request<MigrationScanResult>("migration.scan", {})
      .then((res) => {
        if (cancelled) return;
        if (countUnimported(res) > 0) {
          setMigrationScan(res);
          setMigrationOpen(true);
        } else {
          try {
            localStorage.setItem(MIGRATION_PROMPTED_KEY, "1");
          } catch {
            /* noop */
          }
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [ws.connState]);

  const closeMigrationModal = useCallback(() => {
    setMigrationOpen(false);
    try {
      localStorage.setItem(MIGRATION_PROMPTED_KEY, "1");
    } catch {
      /* noop */
    }
  }, []);
  /** 每次从外部打开设置都带递增序号，确保已在设置页时也能跳到目标分区 */
  const [settingsRoute, setSettingsRoute] = useState<{ section: SectionId; nonce: number }>({ section: "account", nonce: 0 });
  /** 首次进入分屏工作区后常驻挂载：切走再切回不重启 PTY 会话 */
  const [shellMounted, setShellMounted] = useState(false);
  const [account, setAccount] = useState<AccountOverview | null>(null);
  const [nickname, setNickname] = useState(() => loadPrefs().nickname);
  const [accountChip, setAccountChip] = useState(() => computeChip());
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
  const chat = useChat(ws.connState === "open");
  const collab = useCollab(ws.connState === "open");
  const chatBot = collab.bots.find((bot) => bot.id === botChatId);
  const botChatVisible = view === "bot" && Boolean(chatBot);
  // 语音输入热键（全局）：识别结果通过事件注入当前输入框
  useVoiceInput(true);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  useEffect(
    () => subscribeVoice((state, message) => setVoiceError(state === "error" ? message ?? "语音输入失败" : null)),
    []
  );
  const [approvalBusy, setApprovalBusy] = useState<Record<string, "approve" | "reject">>({});
  const [focusChangeFile, setFocusChangeFile] = useState<{ path: string; nonce: number } | null>(null);
  const [worktreeDiff, setWorktreeDiff] = useState<WorktreeDiffState>({ loading: false, data: null, error: null });
  const [worktreeBusy, setWorktreeBusy] = useState<"apply" | "discard" | null>(null);
  const [worktreeMessage, setWorktreeMessage] = useState<string | null>(null);
  /** 执行中追问排队后的提示（下一轮自动续跑） */
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  /** 手动唤起电脑操控可视化小窗的递增序号 */
  const [computerWindowNonce, setComputerWindowNonce] = useState(0);

  const selectedTask = ws.tasks.find((t) => t.id === selectedId) ?? null;
  /**
   * 侧栏未读蓝点：任务在用户不在该会话时跑完就记一个未读，点进会话即清除。
   * 只在任务视图下「正在看的会话」才算已读，看别页时跑完仍会留蓝点。
   */
  const viewingTaskId = view === "tasks" ? selectedId : null;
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
  const savedModel = selectedTask?.modelChoice;
  const modelId = modelDraft && modelDraft.taskId === selectedId
    ? modelDraft.modelId
    : savedModel?.mode === "manual" ? savedModel.modelId : "";
  const detail = selectedId ? ws.details[selectedId] : undefined;
  const taskRunning = selectedTask?.status === "running" || selectedTask?.status === "queued";
  const configuredFollowUp = daemonSettings.settings.followUp.mode;
  const followUpMode = selectedTask?.workerId && configuredFollowUp === "steer" ? "queue" : configuredFollowUp;

  // 选中任务时自动在对话右侧展开执行视图（编程视图标签）；同一任务只自动打开一次，用户手动收起后不反复弹出
  const visualAutoTaskRef = useRef<string | null>(null);
  useEffect(() => {
    if (view !== "tasks") return;
    const taskId = selectedTask?.id;
    if (!taskId || visualAutoTaskRef.current === taskId) return;
    visualAutoTaskRef.current = taskId;
    const shell = useShell.getState();
    if (shell.dockMaximized) shell.setDockMaximized(false);
    shell.openDockTab("visual");
  }, [view, selectedTask?.id]);

  // 切换任务时清空上一任务的节点聚焦请求
  useEffect(() => {
    setVisualFocus(null);
  }, [selectedId]);

  // 执行视图宽度按当前任务的阶段列与节点数自适应（手动拖拽后保持不变，直到数据或标签再次变化）
  const visualDockWidth = useMemo(() => {
    if (!visualActive || !selectedTask) return null;
    return suggestVisualDockWidth(buildTaskVisualOverview(detail, ws.experts, selectedTask.status));
  }, [visualActive, selectedTask, detail, ws.experts]);
  useEffect(() => {
    if (visualDockWidth === null || dockMaximized) return;
    setDockWidth(visualDockWidth);
  }, [visualDockWidth, dockMaximized, setDockWidth]);

  /** 待审阅的引擎文件改动：fs.writeFile 审批 → 编辑器内联 diff（绝对路径按任务工作区还原） */
  const fileProposals = useMemo<FileProposal[]>(() => {
    return ws.approvals
      .filter((a) => a.actionType === "fs.writeFile" && Boolean(a.payload.filePath))
      .map((a) => {
        const relPath = String(a.payload.filePath);
        const task = ws.tasks.find((t) => t.id === a.taskId);
        // 多根工作区：引擎在审批里带出该改动所属的根，缺省回落任务主目录
        const root = a.payload.rootPath ?? task?.workspacePath ?? workspace;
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
  }, [ws.approvals, ws.tasks, workspace]);

  const recentWorkspaces = useMemo(() => {
    const set = new Set<string>();
    if (effectiveWorkspace) set.add(effectiveWorkspace);
    for (const t of ws.tasks) set.add(t.workspacePath);
    return [...set].slice(0, 8);
  }, [ws.tasks, effectiveWorkspace]);

  useEffect(() => {
    if (view === "workspace") setShellMounted(true);
  }, [view]);

  /** Git / 完整审阅页：回到任务上下文，并在右侧文件面板打开目标文件 */
  const openFileInDock = useCallback((filePath: string) => {
    setDockMaximized(false);
    setDockTab("files");
    setFileOpenRequest({ path: filePath, nonce: Date.now() });
  }, [setDockMaximized, setDockTab]);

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
        setIsolation(localStorage.getItem(ISOLATION_STORAGE_KEY) === "local" ? "local" : "worktree");
      }
    };
    const onCloud = () => setAccountChip(computeChip());
    window.addEventListener("myagent:prefs-changed", onPrefs);
    window.addEventListener("myagent:cloud-changed", onCloud);
    return () => {
      window.removeEventListener("myagent:prefs-changed", onPrefs);
      window.removeEventListener("myagent:cloud-changed", onCloud);
    };
  }, [selectedId]);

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
    setView("tasks");
    setSelectedId(taskId);
    if (useShell.getState().dockMaximized) setDockMaximized(false);
    setModelDraft(null);
    setSubmitError(null);
    setQueueNotice(null);
    const task = ws.tasks.find((t) => t.id === taskId);
    if (task) setWorkspace(task.workspacePath);
  };

  const openBotChat = (botId: string, options?: { kickoff?: boolean }) => {
    setPanel(null);
    setBotChatId(botId);
    if (options?.kickoff) setKickoffBotId(botId);
    setView("bot");
    if (useShell.getState().dockMaximized) setDockMaximized(false);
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

  /** 新建任务：回到空状态并清空草稿（侧栏入口、项目行 + 与 ⌘N 共用） */
  const startNewThread = useCallback((workspacePath?: string) => {
    if (typeof workspacePath === "string" && workspacePath.trim()) {
      const target = workspacePath.trim();
      setWorkspace(target);
      localStorage.setItem(WORKSPACE_STORAGE_KEY, target);
      setExtraRoots((prev) => {
        const next = prev.filter((p) => p.trim() && p !== target);
        if (next.length !== prev.length) {
          localStorage.setItem(EXTRA_ROOTS_STORAGE_KEY, JSON.stringify(next));
        }
        return next;
      });
    }
    setView("tasks");
    setSelectedId(null);
    if (useShell.getState().dockMaximized) setDockMaximized(false);
    setModelDraft(null);
    setSubmitError(null);
    setQueueNotice(null);
  }, []);

  /** 打开设置弹窗；section 指定从个人主页 / 侧栏直接落到某个分区 */
  const showSettings = useCallback((section: SectionId = "account") => {
    setSettingsRoute((prev) => ({ section, nonce: prev.nonce + 1 }));
    setSettingsOpen(true);
  }, []);

  // 其他组件可通过事件打开指定设置分区（例如模型池里的「管理模型」）
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<OpenSettingsDetail>).detail;
      showSettings(detail?.section ?? "account");
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen);
  }, [showSettings]);

  // 设置页「打开内置浏览器」或 Agent browser.open 事件：关闭设置弹窗并打开右侧内置浏览器面板
  useEffect(() => {
    const openBrowser = (url?: string) => {
      setSettingsOpen(false);
      useShell.getState().openDockTab("browser");
      if (url) {
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent("myagent:browser-open-url", { detail: { url } }));
        }, 60);
      }
    };
    const onOpenBrowser = (event: Event) => {
      openBrowser((event as CustomEvent<{ url?: string }>).detail?.url);
    };
    window.addEventListener("myagent:open-browser", onOpenBrowser);
    const unsub = daemonRpc.onEvent((ev) => {
      if (ev.type === "browser.open_url" && typeof ev.url === "string" && ev.url) {
        openBrowser(ev.url);
      }
    });
    return () => {
      window.removeEventListener("myagent:open-browser", onOpenBrowser);
      unsub();
    };
  }, []);

  // 内置浏览器「批注」发送到任务输入框：写入批注文案，如携带截图则自动登记为图片附件
  useEffect(() => {
    const onAnnotate = (event: Event) => {
      const payload = (event as CustomEvent<BrowserAnnotationPayload>).detail;
      if (!payload?.note) return;
      const snippet = `[浏览器批注] ${payload.url}\n${payload.note}`;
      setView("tasks");
      setPrompt((prev) => (prev.trim() ? `${prev.trim()}\n\n${snippet}` : snippet));
      if (payload.screenshotDataUrl && ws.connState === "open") {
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
            writeAttachments(targetKey, (prev) => [...prev, { id: info.id, name: info.name, dataURL: payload.screenshotDataUrl! }]);
          })
          .catch(() => undefined)
          .finally(() => setAttaching(false));
      }
    };
    window.addEventListener(BROWSER_ANNOTATE_EVENT, onAnnotate);
    return () => window.removeEventListener(BROWSER_ANNOTATE_EVENT, onAnnotate);
  }, [ws, writeAttachments, promptDraftKey]);

  // 全局快捷键（可在设置页重绑定）：⌘, 打开设置；⌘N 新建任务；⌘⇧P 显示 / 隐藏宠物
  useShortcuts({
    "app.settings": () => {
      showSettings("general");
      return true;
    },
    "app.newTask": () => {
      startNewThread();
      return true;
    },
    "app.togglePet": () => {
      const prefs = loadPrefs();
      savePrefs({ ...prefs, petVisible: !prefs.petVisible });
      notifyPrefsChanged();
      return true;
    }
  });

  /** 图片附件：读取为 dataURL → 上传 daemon 登记 → 派发时以 id 引用 */
  const handleAttach = useCallback(
    async (files: File[]) => {
      setAttaching(true);
      setSubmitError(null);
      // 读取上传是异步的：先固定目标会话草稿键，避免期间切走会话后图片落到别的对话里
      const targetKey = promptDraftKey;
      try {
        for (const file of files.slice(0, 4)) {
          const dataURL = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(new Error("图片读取失败"));
            reader.readAsDataURL(file);
          });
          const info = await ws.uploadAttachment({ name: file.name, mimeType: file.type, data: dataURL });
          writeAttachments(targetKey, (prev) => [...prev, { id: info.id, name: info.name, dataURL }]);
        }
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : String(err));
      } finally {
        setAttaching(false);
      }
    },
    [ws, writeAttachments, promptDraftKey]
  );

  const handleWorkspaceChange = (v: string) => {
    setWorkspace(v);
    localStorage.setItem(WORKSPACE_STORAGE_KEY, v);
  };

  const handleExtraRootsChange = (roots: string[]) => {
    const next = roots.filter((p) => p.trim() && p !== String(workspace ?? "").trim());
    setExtraRoots(next);
    localStorage.setItem(EXTRA_ROOTS_STORAGE_KEY, JSON.stringify(next));
  };

  const handleIsolationChange = (v: "local" | "worktree") => {
    setIsolation(v);
    localStorage.setItem(ISOLATION_STORAGE_KEY, v);
  };

  const applySandboxMode = useCallback(
    (mode: SandboxMode) => {
      void daemonSettings
        .update({ sandbox: { mode } })
        .catch((err) => setSubmitError(err instanceof Error ? err.message : String(err)));
    },
    [daemonSettings.update]
  );

  const handleSandboxModeChange = useCallback(
    (mode: SandboxMode) => {
      if (mode === "full-access" && daemonSettings.settings.sandbox.mode !== "full-access") {
        setFullAccessConfirmOpen(true);
        return;
      }
      applySandboxMode(mode);
    },
    [applySandboxMode, daemonSettings.settings.sandbox.mode]
  );

  const enabledExperts = useMemo(() => ws.experts.filter((expert) => expert.enabled), [ws.experts]);

  const handleSubmit = useCallback(async () => {
    const rawText = prompt.trim() || (attachments.length > 0 ? "请分析附件图片，理解需求后完成相应处理" : "");
    if (!rawText || submitting) return;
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
    const modelChoice: TaskModelChoice | undefined = ws.taskModels === null
      ? undefined
      : modelId ? { mode: "manual", modelId } : { mode: "auto" };
    const selection = {
      expertId: effectiveExpertId,
      botId: effectiveBotId,
      skillIds: effectiveSkillIds,
      modelChoice,
      preferredModelId: modelChoice ? undefined : modelId,
      attachmentIds
    };
    try {
      if (selectedTask) {
        // 同任务追问保留历史上下文与原工作目录，执行时机由引擎按当前设置选择。
        const result = await ws.followUp(selectedTask.id, text, selection);
        if (result.steered) setQueueNotice(t("general.followUp.steering"));
        else if (result.queued) setQueueNotice(t("general.followUp.queued", { position: result.position ?? 1 }));
      } else {
        // 未选项目目录也允许派发：任务落到「项目外任务目录」（留空由引擎兜底到主目录）
        if (effectiveWorkspace) localStorage.setItem(WORKSPACE_STORAGE_KEY, effectiveWorkspace);
        const taskId = await ws.startTask({
          prompt: text,
          workspace: effectiveWorkspace,
          ...selection,
          isolation,
          attachmentIds,
          extraRoots: effectiveWorkspace ? extraRoots : []
        });
        setSelectedId(taskId);
      }
      clearDraft(promptDraftKey);
      setPromptState("");
      setTurnBotId("");
      setTurnSkillIds([]);
      setAttachments([]);
      setModelDraft(null);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }, [prompt, attachments, submitting, selectedTask, effectiveWorkspace, extraRoots, expertId, turnBotId, turnSkillIds, collab.bots, ws, modelId, isolation, setAttachments]);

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
      return { taskId };
    },
    [ws]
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
    async (approvalId: string, approved: boolean, content?: string, feedback?: string) => {
      setApprovalBusy((prev) => ({ ...prev, [approvalId]: approved ? "approve" : "reject" }));
      try {
        await ws.resolveApproval(approvalId, approved, content, feedback);
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : String(err));
      } finally {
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
    if (selectedId) void ws.ensureDetail(selectedId, true);
    if (changesOpen) void refreshWorktreeDiff();
  }, [ws, selectedId, changesOpen, refreshWorktreeDiff]);

  const composer = (
    <Composer
      value={prompt}
      onChange={setPrompt}
      onSubmit={() => void handleSubmit()}
      submitting={submitting}
      disabled={ws.connState !== "open"}
      placeholder={
        selectedTask
          ? taskRunning
            ? t(`general.followUp.placeholder.${followUpMode}`)
            : "继续任务…（/ 召唤 Skill · @ 召唤 Bot）"
          : "描述任务…（/ 召唤 Skill · @ 召唤 Bot）"
      }
      workspace={effectiveWorkspace}
      onWorkspaceChange={handleWorkspaceChange}
      onRegisterProject={(p, name) => ws.addProject(p, name)}
      extraRoots={extraRoots}
      onExtraRootsChange={handleExtraRootsChange}
      recentWorkspaces={recentWorkspaces}
      experts={enabledExperts}
      expertId={expertId}
      onExpertChange={setExpertId}
      bots={collab.bots}
      turnBotId={turnBotId}
      onTurnBotChange={setTurnBotId}
      skills={ws.skills}
      turnSkillIds={turnSkillIds}
      onTurnSkillsChange={setTurnSkillIds}
      onRefreshSkills={() => void ws.refreshSkills(effectiveWorkspace || undefined)}
      models={ws.models}
      taskModels={ws.taskModels}
      modelId={modelId}
      modelName={selectedTask?.modelName}
      onModelChange={(id) => setModelDraft({ taskId: selectedId, modelId: id })}
      onManageModels={() => setPanel("models")}
      mode={selectedTask ? "followUp" : "new"}
      taskId={selectedId}
      isolation={selectedTask ? selectedTask.isolation ?? "local" : isolation}
      onIsolationChange={handleIsolationChange}
      sandboxMode={daemonSettings.settings.sandbox.mode}
      onSandboxModeChange={handleSandboxModeChange}
      branchName={selectedTask?.branchName}
      running={Boolean(taskRunning)}
      onStop={() => void handleStop()}
      queueWhileRunning={followUpMode !== "interrupt"}
      attachments={attachments}
      attaching={attaching}
      onAttach={(files) => void handleAttach(files)}
      onRemoveAttachment={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
      dockOpen={dockOpen}
    />
  );

  const errorBanner = (submitError || ws.error) && (
    <div className="mb-2 w-full rounded-[10px] bg-red-bg px-3.5 py-2 text-xs text-red">
      {submitError ?? ws.error}
    </div>
  );

  const composerBlock = (
    <>
      {errorBanner}
      {queueNotice && (
        <div className="mb-2 w-full rounded-[10px] bg-subtle px-3.5 py-2 text-xs text-fg-muted">
          {queueNotice}
        </div>
      )}
      {composer}
    </>
  );

  const dockVisible = dockOpen;
  const primaryHidden = (dockVisible && dockMaximized) || view === "workspace";

  return (
    <div className="flex h-full min-h-0 overflow-hidden">
      <Sidebar
        tasks={ws.tasks}
        approvals={ws.approvals}
        projects={ws.projects}
        selectedId={view === "tasks" ? selectedId : null}
        unreadTaskIds={unreadTaskIds}
        onSelect={handleSelect}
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
        onNewThread={startNewThread}
        onOpenExperts={() => setPanel("experts")}
        onOpenModels={() => setPanel("models")}
        onOpenChat={() => setView("chat")}
        onOpenGroups={() => setView("groups")}
        onNewGroup={() => {
          setGroupCreation({ botId: botChatVisible && botChatId ? botChatId : undefined });
          setView("groups");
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
        onRemoveProject={(p) => ws.removeProject(p)}
        chatActive={view === "chat"}
        groupsActive={view === "groups"}
        settingsActive={settingsOpen}
        connState={ws.connState}
        accountName={session?.user.displayName || session?.user.email || "云端账户"}
        nickname={nickname}
        accountChip={accountChip}
        busy={busy}
        onLogout={onLogout}
      />

      <div
        className={`${primaryHidden || botChatVisible ? "hidden" : "flex"} relative min-h-0 min-w-[360px] flex-1 flex-col`}
        aria-hidden={primaryHidden || botChatVisible ? true : undefined}
        // macOS 悬浮标题栏：内容整体下移一条标题栏高度，顶部空白处可拖动窗口
        data-titlebar-inset="pane"
        data-tauri-drag-region
      >
      {!dockOpen && view !== "groups" && !(view === "tasks" && selectedTask) && (
        <button
          type="button"
          className="absolute right-3 z-20 flex h-7 items-center gap-1.5 rounded-lg bg-subtle px-2.5 text-xs text-fg-muted hover:bg-hover hover:text-fg"
          style={{ top: "calc(10px + var(--titlebar-inset, 0px))" }}
          onClick={() => setDockOpen(true)}
          title="打开右侧工作面板"
        >
          <PanelRightOpen size={14} />
          <span>工具面板</span>
        </button>
      )}
      {view === "groups" ? (
        <GroupChatView
          collab={collab}
          skills={ws.skills}
          onRefreshSkills={() => void ws.refreshSkills(effectiveWorkspace || undefined)}
          creation={groupCreation}
          setCreation={setGroupCreation}
          projects={ws.projects}
          approvals={ws.approvals}
          approvalBusy={approvalBusy}
          onResolve={(id, approved) => void handleResolve(id, approved)}
          onOpenTask={handleSelect}
          disabled={ws.connState !== "open"}
          dockOpen={dockOpen}
        />
      ) : view === "chat" ? (
        <ChatView
          chat={chat}
          models={ws.models}
          taskModels={ws.taskModels}
          experts={enabledExperts}
          bots={collab.bots}
          skills={ws.skills}
          onRefreshSkills={() => void ws.refreshSkills(effectiveWorkspace || undefined)}
          workspacePath={effectiveWorkspace}
          disabled={ws.connState !== "open"}
          dockOpen={dockOpen}
        />
      ) : selectedTask ? (
        <TaskThread
          task={selectedTask}
          detail={detail}
          experts={ws.experts}
          pendingApprovals={ws.approvals.filter((a) => a.taskId === selectedTask.id)}
          approvalBusy={approvalBusy}
          onResolve={(id, approved) => void handleResolve(id, approved)}
          onRefresh={handleRefresh}
          onOpenWeb={() => window.open(WEB_WORKBENCH_URL, "_blank", "noreferrer")}
          changesOpen={dockOpen}
          onToggleChanges={() => setDockOpen(!dockOpen)}
          onOpenChanges={(filePath?: string) => {
            if (filePath) setFocusChangeFile({ path: filePath, nonce: Date.now() });
            setDockTab("changes");
            setDockOpen(true);
          }}
          onOpenFiles={() => {
            setDockTab("files");
            setDockOpen(true);
          }}
          onDiscardWorktree={selectedTask.isolation === "worktree" ? () => void handleDiscardWorktree() : undefined}
          onEditPrompt={async (newPrompt: string, attachmentIds: string[], round: number) => {
            // 覆盖指定轮次：daemon 删除该轮及之后的事件后按同一轮重新执行。
            await daemonRpc.request("task.editTurn", {
              taskId: selectedTask.id,
              round,
              prompt: newPrompt,
              attachmentIds
            });
            await ws.ensureDetail(selectedTask.id, true);
            await ws.refreshTasks();
          }}
          onCancelRunning={taskRunning ? () => void handleStop() : undefined}
          onOpenComputerWindow={() => setComputerWindowNonce((n) => n + 1)}
          executionOpen={visualActive}
          onToggleExecution={() => {
            if (visualActive) {
              setDockOpen(false);
              return;
            }
            if (dockMaximized) setDockMaximized(false);
            setDockTab("visual");
          }}
          onOpenExecution={(nodeId) => {
            if (dockMaximized) setDockMaximized(false);
            setDockTab("visual");
            if (nodeId) setVisualFocus({ nodeId, nonce: Date.now() });
          }}
          composer={composerBlock}
        />
      ) : (
        <NewThread composer={composerBlock} onSuggestion={setPrompt} recentTask={recentUnfinishedTask} onResume={handleSelect} dockOpen={dockOpen} />
      )}
      </div>

      {chatBot && (
        <div
          className={botChatVisible && !primaryHidden ? "flex min-h-0 min-w-0 flex-1" : "hidden"}
          data-titlebar-inset="pane"
          data-tauri-drag-region
        >
          <BotChatView
            key={chatBot.id}
            bot={chatBot}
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
            onManage={() => openBotSettings(chatBot.id)}
            onOpenTask={openBotTask}
            onUpdateBotModel={async (botId, preferredModelId) => {
              await collab.updateBot(botId, { preferredModelId });
            }}
            onRunAutomation={async (automationId) => {
              await collab.runAutomation(automationId);
            }}
          />
        </div>
      )}

      {/* 工作区常驻挂载：切走再切回不重启 PTY 会话 */}
      {shellMounted && (
        <div
          className={view === "workspace" ? "min-h-0 min-w-0 flex-1" : "hidden"}
          data-titlebar-inset="pane"
          data-tauri-drag-region
        >
          <ShellWorkspace defaultCwd={effectiveWorkspace} connected={ws.connState === "open"} tasks={ws.tasks} visible={view === "workspace"} />
        </div>
      )}



      {panel === "experts" && (
        <ExpertsPanel
          experts={ws.experts}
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
      )}
      {panel === "models" && (
        <ModelsPanel
          models={ws.models} taskModels={ws.taskModels} onAddPersonal={ws.addPersonalModel}
          onLoadRemoteModels={ws.loadRemoteModels}
          onToggle={ws.toggleModel} onClose={() => setPanel(null)} onRefresh={ws.refreshModels}
        />
      )}
      {panel === "plugins" && (
        <PluginsPanel
          plugins={ws.plugins}
          onClose={() => setPanel(null)}
          onRefresh={ws.refreshPlugins}
          onInstall={(source) => ws.installPlugin(source)}
          onUninstall={(id) => ws.uninstallPlugin(id)}
        />
      )}
      {panel === "memory" && (
        <MemoryPanel
          memories={ws.memories}
          projects={ws.projects}
          bots={collab.bots}
          onClose={() => setPanel(null)}
          onRefresh={ws.refreshMemories}
          onAdd={(content, scope, projectPath, botId) => ws.addMemory(content, scope, projectPath, botId)}
          onUpdate={(id, content) => ws.updateMemory(id, content)}
          onDelete={(id) => ws.deleteMemory(id)}
        />
      )}
      {panel === "bots" && (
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
          onClose={() => setPanel(null)}
          onRefresh={async () => {
            await Promise.all([collab.refreshBots(), collab.refreshAutomations(), collab.refreshBotRuns(), ws.refreshModels(), ws.refreshExperts()]);
          }}
          onOpenChat={openBotChat}
          onOpenTask={openBotTask}
        />
      )}

      {quickCreateBotMode && (
        <BotQuickCreateModal
          open
          templates={collab.botTemplates}
          loadingTemplates={false}
          initialMode={quickCreateBotMode}
          experts={ws.experts}
          models={ws.models}
          taskModels={ws.taskModels}
          projects={ws.projects}
          existingBotCount={collab.bots.length}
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
      )}

      <RightDock
        suppressed={view === "groups"}
        visualBadge={
          detail && (selectedTask?.status === "running" || selectedTask?.status === "queued")
            ? Object.values(detail.nodes).filter(
                (n) => !isSystemNodeId(n.nodeId) && (n.status === "running" || n.status === "waiting_approval")
              ).length
            : 0
        }
        filesBadge={fileProposals.length}
        changesBadge={ws.approvals.filter((a) => !selectedId || a.taskId === selectedId).length}
        onQuickOpenFile={handleQuickOpenFile}
        onMenuOpenChange={setDockMenuOpen}
        summaryPane={
          <TaskSummaryPane
            task={selectedTask}
            detail={detail}
            experts={ws.experts}
            fileProposals={fileProposals}
            worktreeDiff={worktreeDiff}
            workspacePath={effectiveWorkspace}
            onOpenFile={openFileInDock}
            onOpenFilesTab={() => setDockTab("files")}
          />
        }
        visualPane={
          <AgentVisualBoard
            compact={!dockMaximized}
            task={selectedTask}
            detail={detail}
            experts={ws.experts}
            pendingApprovals={selectedTask ? ws.approvals.filter((a) => a.taskId === selectedTask.id) : []}
            approvalBusy={approvalBusy}
            onResolve={(id, approved, feedback) => void handleResolve(id, approved, undefined, feedback)}
            onOpenChanges={() => {
              setDockTab("changes");
              setDockOpen(true);
            }}
            onOpenComputerWindow={() => setComputerWindowNonce((n) => n + 1)}
            focusNodeRequest={visualFocus}
          />
        }
        filesPane={
          <Suspense fallback={<div className="flex h-full items-center justify-center text-xs text-fg-muted">正在加载编辑器…</div>}>
            <FilesView
              hidden={false}
              docked={!dockMaximized}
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
              defaultRoot={effectiveWorkspace}
              models={ws.models}
              taskModels={ws.taskModels}
              onDispatchEdit={handleEditorEdit}
              onManageModels={() => setPanel("models")}
              onOpenTask={(taskId) => {
                setView("tasks");
                setSelectedId(taskId);
              }}
            />
          </Suspense>
        }
        changesPane={
          selectedTask ? (
            <div className="flex h-full min-h-0 flex-col">
              <div className="min-h-0 flex-1">
                <TaskChangesView
                  task={selectedTask}
                  worktreePathOverride={detail?.worktree?.worktreePath}
                  baseRefOverride={detail?.worktree?.baseRef}
                  compact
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
              </div>
              {ws.approvals.filter((a) => a.taskId === selectedTask.id).length > 0 && (
                <div className="max-h-[34%] shrink-0 overflow-y-auto border-t border-line p-2">
                  <div className="px-1 pb-1 text-[11px] font-medium text-fg-muted">
                    待处理审批 · {ws.approvals.filter((a) => a.taskId === selectedTask.id).length}
                  </div>
                  <ChangesPanel
                    approvalsOnly
                    task={selectedTask}
                    detail={detail}
                    pendingApprovals={ws.approvals.filter((a) => a.taskId === selectedTask.id)}
                    approvalBusy={approvalBusy}
                    onResolve={(id, approved, feedback) => void handleResolve(id, approved, undefined, feedback)}
                    worktreeDiff={worktreeDiff}
                    onRefreshDiff={() => void refreshWorktreeDiff()}
                    onApply={() => void handleApplyWorktree()}
                    onDiscard={() => void handleDiscardWorktree()}
                    worktreeBusy={worktreeBusy}
                    worktreeMessage={worktreeMessage}
                  />
                </div>
              )}
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs text-fg-muted">
              <span>选择一个任务后查看文件变更与审批。</span>
              <button type="button" className="rounded-full border border-line px-3 py-1 hover:bg-hover" onClick={() => setDockTab("files")}>
                浏览项目文件
              </button>
            </div>
          )
        }
        terminalPane={<DockTerminalPane cwd={effectiveWorkspace} connected={ws.connState === "open"} />}
        browserPane={<DockBrowserPane overlayOpen={dockMenuOpen || Boolean(panel) || Boolean(quickCreateBotMode) || Boolean(groupCreation) || settingsOpen || migrationOpen} />}
        gitPane={
          <GitPanel
            connected={ws.connState === "open"}
            projects={ws.projects}
            tasks={ws.tasks}
            selectedTaskId={selectedId}
            compact={!dockMaximized}
            onFollowUp={async (taskId, prompt) => {
              await ws.followUp(taskId, prompt, { attachmentIds: [] });
            }}
            onOpenFile={openFileInDock}
          />
        }
        worktreesPane={
          <WorktreesView
            tasks={ws.tasks}
            details={ws.details}
            projects={ws.projects}
            taskModels={ws.taskModels}
            experts={ws.experts}
            connected={ws.connState === "open"}
            onDispatch={handleDispatchWorktrees}
            onOpenTask={(taskId, openChanges) => {
              setView("tasks");
              setSelectedId(taskId);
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
        }
      />

      {settingsOpen && (
        <SettingsShell
          connected={ws.connState === "open"}
          daemon={daemonSettings}
          overview={account}
          session={session}
          initialSection={settingsRoute.section}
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
      )}

      <PetOverlay tasks={ws.tasks} />

      <ComputerUseMiniWindow
        actions={ws.computerActions}
        latestFrame={ws.latestComputerFrame}
        pendingApprovals={ws.approvals}
        approvalBusy={approvalBusy}
        onResolve={(id, approved, feedback) => void handleResolve(id, approved, undefined, feedback)}
        onRefreshFrame={ws.refreshComputerFrame}
        onOpenTask={handleSelect}
        openNonce={computerWindowNonce}
      />

      <MigrationModal
        open={migrationOpen}
        connected={ws.connState === "open"}
        initialScan={migrationScan}
        onClose={closeMigrationModal}
      />

      <FullAccessConfirmDialog
        open={fullAccessConfirmOpen}
        onCancel={() => setFullAccessConfirmOpen(false)}
        onConfirm={() => {
          setFullAccessConfirmOpen(false);
          applySandboxMode("full-access");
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
  );
}
