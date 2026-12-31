import { useConfirmAction } from "./ConfirmAction";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Columns2, Monitor, RefreshCw, ShieldAlert, Smartphone, Tablet } from "lucide-react";
import type { FsReadBatchResult, GitStatusResult, LogicalModel, TaskModelOption } from "@myagent/protocol-sdk";
import { belongsToRoot, canReload, createRefreshBatch } from "../lib/editor-refresh";
import { daemonRpc } from "../lib/daemon-rpc";
import { dispatchBrowserAnnotation } from "../lib/browser";
import { currentTheme, languageLabel, languageOf, moveModel, releaseModel, type EditorTheme } from "../lib/monaco-setup";
import { detectFilePreviewKind, type PreviewViewport, type PreviewViewMode } from "../lib/preview-types";
import { usePreviewStore } from "../store/preview";
import { taskModelName } from "../lib/task-models";
import { buildEditPrompt, EDITOR_MODEL_STORAGE_KEY, type EditorSelection } from "../lib/editor-ai";
import { useShortcuts } from "../lib/shortcuts";
import { loadPrefs } from "../lib/prefs";
import { pickFolders } from "../lib/folder-picker";
import { fileRoot, uniqueFolders } from "../lib/project-folders";
import {
  baseName,
  joinPath,
  relativeTime,
  type FileProposal,
  type FsEntry,
  type FsReadResult,
  type ProjectInfo
} from "../lib/workspace-types";
import { CodeEditor, type CodeEditorHandle } from "./editor/CodeEditor";
import { EditorTabBar } from "./editor/EditorTabBar";
import { EditorSidebar } from "./editor/EditorSidebar";
import { EditorToolbar } from "./editor/EditorToolbar";
import { EditorStatusBar } from "./editor/EditorStatusBar";
import { EditorEmptyState } from "./editor/EditorEmptyState";
import { AiRewritePanel } from "./editor/AiRewritePanel";
import { QuickOpen } from "./editor/QuickOpen";
import { ProposalReview } from "./editor/ProposalReview";
import { UnifiedPreviewBody } from "./preview/UnifiedPreviewBody";
import { TaskModelPicker } from "./TaskModelPicker";

const SIDEBAR_WIDTH_KEY = "myagent.editor.sidebarWidth";

interface FilesViewProps {
  projects: ProjectInfo[];
  disabled: boolean;
  /** 兼容旧调用：由外部控制 display:none；RightDock 内通常使用 visible */
  hidden?: boolean;
  /** 当前是否为右侧 Dock 的活动标签：隐藏时暂停快捷键，恢复时重排 Monaco */
  visible?: boolean;
  /** 窄右栏模式：精简工具条、默认收窄文件树 */
  docked?: boolean;
  /** Git / 完整审阅页请求打开的文件（nonce 用于重复打开同一路径） */
  openRequest?: { path: string; nonce: number } | null;
  /** 外部触发快速打开文件名弹窗（例如右侧面板 `+` 菜单里的「搜索文件名」） */
  quickOpenNonce?: number;
  /** 右栏最大化 / 恢复由外壳提供 */
  onExpand?: () => void;
  /** 引擎提议的文件改动（fs.writeFile 审批） */
  proposals?: FileProposal[];
  resolving?: Record<string, "approve" | "reject">;
  onResolveProposal?: (approvalId: string, approved: boolean, content?: string, feedback?: string) => void;
  /** 默认打开的工作区根（当前任务的 workspacePath） */
  defaultRoot?: string;
  /** 本次任务选中的附加目录。侧栏注册过的其他项目不自动参与搜索。 */
  taskRoots?: string[];
  /** 与任务输入框同源的逻辑模型（引擎未上报任务模型时的兜底列表） */
  models?: LogicalModel[];
  /** 与任务输入框同源的任务模型池；null 表示引擎没有上报 */
  taskModels?: TaskModelOption[] | null;
  /** 以选定目录派发一个 AI 改写任务；返回任务 ID */
  onDispatchEdit?: (input: { root: string; prompt: string; modelId: string }) => Promise<{ taskId: string }>;
  onManageModels?: () => void;
  onOpenTask?: (taskId: string) => void;
  getEditProgress?: (taskId: string) => string;
  /** 把当前文件送到工作区的分屏里（编辑器 pane） */
  onOpenInSplit?: (filePath: string) => void;
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);
/** 快捷键展示文案：macOS 用 ⌘K，其余平台 Ctrl+K */
const AI_SHORTCUT_LABEL = IS_MAC ? "⌘K" : "Ctrl+K";

interface OpenFile {
  path: string;
  /** 最近一次从磁盘读到 / 写入磁盘的内容；未保存草稿在 Monaco model 里 */
  content: string;
  binary: boolean;
  truncated: boolean;
  size: number;
  mtime: number;
  dirty: boolean;
  /** 后台进程改过磁盘：非当前文件先打标，切过去时再重载 */
  stale: boolean;
}

/** 守护进程可能运行在 Windows（反斜杠路径），路径拼接与父子判断必须兼容两种分隔符 */
function parentDir(path: string): string {
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return idx > 0 ? path.slice(0, idx) : "";
}

/** 相对工作区根的展示路径 */
function relToRoot(path: string, root: string): string {
  if (!root) return path;
  const base = root.replace(/[/\\]+$/, "");
  if (path === base) return baseName(path);
  if (path.startsWith(`${base}/`) || path.startsWith(`${base}\\`)) return path.slice(base.length + 1);
  return path;
}

/**
 * 本机编辑器视图（对齐 Cursor / Codex 的单窗口形态）：
 * 左侧文件树 → 标签栏 + Monaco 编辑 → 状态栏；Agent 写文件的审批以左右对比内联审阅，
 * 接受即落盘、拒绝回传给专家重规划。所有磁盘操作仍走 daemon 的 fs.* RPC。
 */
export function FilesView({
  projects,
  disabled,
  hidden,
  visible = true,
  docked = false,
  openRequest,
  quickOpenNonce,
  onExpand,
  proposals,
  resolving,
  onResolveProposal,
  defaultRoot,
  taskRoots,
  models = [],
  taskModels = null,
  onDispatchEdit,
  onManageModels,
  onOpenTask,
  getEditProgress,
  onOpenInSplit
}: FilesViewProps) {
  const confirmAction = useConfirmAction(JSON.stringify([defaultRoot, visible, disabled]));
  const [editorFolders, setEditorFolders] = useState<{ primary?: string; paths: string[] }>({ paths: [] });
  const workspaceRoots = useMemo(() => uniqueFolders([
    defaultRoot ?? "", ...(taskRoots ?? []), ...(editorFolders.primary === defaultRoot ? editorFolders.paths : [])
  ]), [defaultRoot, taskRoots, editorFolders]);
  const roots = useMemo(() => uniqueFolders([...workspaceRoots, ...projects.map(p => p.path)]), [workspaceRoots, projects]);
  /** 侧栏宽度与折叠（持久化），⌘B 切换 */
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    try {
      return Math.min(Math.max(Number(localStorage.getItem(SIDEBAR_WIDTH_KEY)) || 264, 180), 480);
    } catch {
      return 264;
    }
  });
  // 默认保留文件树（与竞品右栏一致），用户可随时收起给 Monaco 留空间
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const [activeRoot, setActiveRoot] = useState<string>(defaultRoot || projects[0]?.path || "");
  const [tree, setTree] = useState<Record<string, FsEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loadingDir, setLoadingDir] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [gitStatus, setGitStatus] = useState<GitStatusResult | null>(null);

  const [tabs, setTabs] = useState<OpenFile[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const [saving, setSaving] = useState(false);
  const [operationError, setError] = useState<string | null>(null);
  const [dirError, setDirError] = useState<{ root: string; dir: string; message: string } | null>(null);
  const error = operationError ?? (dirError?.root === activeRoot ? dirError.message : null);
  const [notice, setNotice] = useState<string | null>(null);

  const [creating, setCreating] = useState<"file" | "dir" | null>(null);
  const [createName, setCreateName] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameName, setRenameName] = useState("");
  const [deleteArmed, setDeleteArmed] = useState(false);

  const [reviewId, setReviewId] = useState<string | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [theme, setTheme] = useState<EditorTheme>(() => currentTheme());
  /** 预览模式按文件路径记忆（Markdown / HTML / SVG / Mermaid / CSV 支持源码 / 分屏 / 预览） */
  const [fileViewModes, setFileViewModes] = useState<Record<string, PreviewViewMode>>({});
  /** Monaco 编辑中的实时预览缓冲区（不覆盖磁盘快照，仅用于实时预览） */
  const [livePreviewDrafts, setLivePreviewDrafts] = useState<Record<string, string>>({});
  const [htmlViewport, setHtmlViewport] = useState<PreviewViewport>("responsive");
  const [previewReloadNonce, setPreviewReloadNonce] = useState(0);

  /** 编辑器内「AI 改写」浮层：模型池与任务输入框同源，改动仍走 fs.writeFile 审批 */
  const [aiOpen, setAiOpen] = useState(false);
  const [aiInstruction, setAiInstruction] = useState("");
  const [aiModelId, setAiModelId] = useState(() => {
    try {
      return localStorage.getItem(EDITOR_MODEL_STORAGE_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const [aiSelection, setAiSelection] = useState<EditorSelection | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiTaskId, setAiTaskId] = useState<string | null>(null);

  const editorRef = useRef<CodeEditorHandle | null>(null);
  const tabsRef = useRef<OpenFile[]>(tabs);
  const treeRef = useRef(tree);
  treeRef.current = tree;
  // Synchronous versions protect edits made while a read or save is in flight.
  const versions = useRef(new Map<string, number>());
  const nextVersion = useRef(0);
  const touch = useCallback((path: string) => {
    const version = ++nextVersion.current;
    versions.current.set(path, version);
    return version;
  }, []);
  const statusSeq = useRef(0);
  const activePathRef = useRef<string | null>(activePath);
  const seenProposals = useRef<Set<string>>(new Set());
  tabsRef.current = tabs;
  activePathRef.current = activePath;

  const activeTab = tabs.find((t) => t.path === activePath) ?? null;
  const reviewProposal = proposals?.find(p => p.approvalId === reviewId) ?? null;
  const dirty = Boolean(activeTab?.dirty);
  const activePreviewKind = activeTab && !activeTab.binary ? detectFilePreviewKind(activeTab.path) : null;
  const defaultPreviewMode: PreviewViewMode = !activePreviewKind
    ? "code"
    : activePreviewKind === "html" && !docked
      ? "split"
      : "preview";
  const activeViewMode: PreviewViewMode = activeTab && activePreviewKind
    ? (fileViewModes[activeTab.path] ?? defaultPreviewMode)
    : "code";
  const activePreviewText = activeTab ? (livePreviewDrafts[activeTab.path] ?? activeTab.content) : "";
  const previewTheme: "light" | "dark" = theme === "myagent-dark" ? "dark" : "light";

  const setActiveFileViewMode = useCallback((mode: PreviewViewMode) => {
    const path = activePathRef.current;
    if (!path) return;
    if (mode !== "code") {
      const live = editorRef.current?.getValue();
      if (typeof live === "string") {
        setLivePreviewDrafts((prev) => (prev[path] === live ? prev : { ...prev, [path]: live }));
      }
    }
    setFileViewModes((prev) => ({ ...prev, [path]: mode }));
  }, []);

  const sendActiveToPreviewPane = useCallback(() => {
    if (!activeTab || !activePreviewKind) return;
    const text = editorRef.current?.getValue() ?? livePreviewDrafts[activeTab.path] ?? activeTab.content;
    usePreviewStore.getState().openPreview({
      title: baseName(activeTab.path),
      kind: activePreviewKind,
      content: text,
      source: "file",
      filePath: activeTab.path,
      size: activeTab.size,
      initialMode: "preview"
    });
  }, [activeTab, activePreviewKind, livePreviewDrafts]);

  const searchRoots = workspaceRoots.includes(activeRoot) ? workspaceRoots : activeRoot ? [activeRoot] : [];
  const rootForTab = useCallback((path: string) => fileRoot(path, workspaceRoots) || fileRoot(path, roots), [workspaceRoots, roots]);
  const aiRoot = activeTab ? rootForTab(activeTab.path) : "";
  const selectedAiModel = taskModels?.find((model) => model.id === aiModelId);
  const aiModelLabel = aiModelId
    ? (selectedAiModel ? taskModelName(selectedAiModel) : models.find((m) => m.id === aiModelId)?.displayName ?? "已选模型")
    : "Auto";

  const pickAiModel = (id: string) => {
    setAiModelId(id);
    try {
      if (id) localStorage.setItem(EDITOR_MODEL_STORAGE_KEY, id);
      else localStorage.removeItem(EDITOR_MODEL_STORAGE_KEY);
    } catch {
      /* 隐私模式下 localStorage 可能不可写，模型选择只是偏好，忽略 */
    }
  };

  const openAi = () => {
    setAiError(null);
    setAiTaskId(null);
    // 点按钮会先让 Monaco 失焦，但选区仍然保留；这里快照一次，之后编辑不再改变上下文
    setAiSelection(editorRef.current?.getSelection() ?? null);
    setAiOpen(true);
  };

  const submitAi = async () => {
    if (!activeTab || !aiRoot || !onDispatchEdit || aiBusy) return;
    const instruction = aiInstruction.trim();
    if (!instruction) return;
    setAiBusy(true);
    setAiError(null);
    setAiTaskId(null);
    try {
      const prompt = buildEditPrompt({
        relPath: relToRoot(activeTab.path, aiRoot),
        language: languageOf(activeTab.path),
        instruction,
        selection: aiSelection
      });
      const res = await onDispatchEdit({ root: aiRoot, prompt, modelId: aiModelId });
      setAiTaskId(res.taskId);
      setAiInstruction("");
    } catch (err) {
      setAiError(err instanceof Error ? err.message : String(err));
    } finally {
      setAiBusy(false);
    }
  };

  // 换文件 / 关文件时收起浮层：避免把旧文件的上下文发给 Agent
  useEffect(() => {
    setAiOpen(false);
  }, [activePath]);

  // 外部触发快速打开（如右侧 `+` 菜单的「搜索文件名」）
  useEffect(() => {
    if (quickOpenNonce && quickOpenNonce > 0) setQuickOpen(true);
  }, [quickOpenNonce]);

  // Follow the task when its selected folders change. A manual dropdown choice can
  // still show a standalone registered project until the next workspace switch.
  const taskScope = JSON.stringify([defaultRoot, ...(taskRoots ?? [])]);
  const previousScope = useRef(taskScope);
  const openSequence = useRef(0);
  useEffect(() => {
    if (taskScope !== previousScope.current || !roots.includes(activeRoot)) {
      previousScope.current = taskScope;
      ++openSequence.current;
      setActiveRoot(roots[0] ?? "");
    }
  }, [roots, activeRoot, taskScope]);

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 2400);
  };

  const showHiddenRef = useRef(showHidden);
  showHiddenRef.current = showHidden;
  const loadDir = useCallback(async (dir: string, hidden = showHiddenRef.current) => {
    setLoadingDir(dir);
    try {
      const entries = await daemonRpc.request<FsEntry[]>("fs.list", { path: dir, showHidden: hidden });
      setDirError(previous => previous?.dir === dir ? null : previous);
      setTree((prev) => ({ ...prev, [dir]: entries }));
    } catch (err) {
      setDirError({ root: activeRoot, dir, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoadingDir(current => current === dir ? null : current);
    }
  }, [activeRoot]);

  /** 隐藏文件开关：重载根目录和所有已展开目录，保留展开状态 */
  const toggleHiddenFiles = () => {
    const next = !showHidden;
    setShowHidden(next);
    if (activeRoot) void loadDir(activeRoot, next);
    for (const dir of expanded) if (dir !== activeRoot && belongsToRoot(dir, activeRoot)) void loadDir(dir, next);
  };

  const refreshGitStatus = useCallback(async () => {
    const seq = ++statusSeq.current;
    if (!activeRoot || disabled) {
      setGitStatus(null);
      return;
    }
    try {
      const next = await daemonRpc.request<GitStatusResult>("git.status", { cwd: activeRoot });
      // 多根工作区可能选中的是子目录：优先使用引擎返回的真实 repoRoot 拼接路径
      if (seq === statusSeq.current) setGitStatus({ ...next, repoRoot: next.repoRoot || activeRoot });
    } catch {
      // 普通目录 / 无 Git 仓库：文件树仍正常使用，不显示错误条
      if (seq === statusSeq.current) setGitStatus(null);
    }
  }, [activeRoot, disabled]);

  const gitByPath = useMemo(() => {
    const map = new Map<string, string>();
    if (!gitStatus) return map;
    for (const file of gitStatus.files) {
      map.set(joinPath(gitStatus.repoRoot, file.path), file.status);
      // 当前树可能是仓库子目录：仅当变更位于该子目录时，去掉子目录前缀再映射一次
      if (activeRoot && activeRoot !== gitStatus.repoRoot) {
        const rootRel = relToRoot(activeRoot, gitStatus.repoRoot).replace(/\\/g, "/");
        const filePath = file.path.replace(/\\/g, "/");
        const prefix = `${rootRel.replace(/\/$/, "")}/`;
        if (rootRel !== activeRoot && filePath.startsWith(prefix)) {
          map.set(joinPath(activeRoot, filePath.slice(prefix.length)), file.status);
        }
      }
    }
    return map;
  }, [gitStatus, activeRoot]);

  const gitStatusFor = useCallback((entryPath: string, isDir: boolean): string | undefined => {
    const direct = gitByPath.get(entryPath);
    if (direct || !isDir) return direct;
    // 引擎只返回变更文件：目录状态取其任一后代，便于折叠目录时仍能看到改动
    const prefix = entryPath.replace(/[/\\]+$/, "") + (entryPath.includes("\\") ? "\\" : "/");
    for (const [path, status] of gitByPath) if (path.startsWith(prefix)) return status;
    return undefined;
  }, [gitByPath]);

  // 引擎连上（或换了根目录）后加载目录：首次挂载时引擎可能还没连上，
  // 之前只按 tree 是否已有缓存判断，连上后不会补拉，文件树会一直空着
  useEffect(() => {
    if (!disabled && activeRoot) void loadDir(activeRoot);
  }, [disabled, activeRoot, loadDir]);

  useEffect(() => {
    void refreshGitStatus();
  }, [refreshGitStatus]);

  // 主题跟随外壳（设置页切换 / 系统深浅色）
  useEffect(() => {
    const onPrefs = () => setTheme(currentTheme());
    window.addEventListener("myagent:prefs-changed", onPrefs);
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", onPrefs);
    return () => {
      window.removeEventListener("myagent:prefs-changed", onPrefs);
      mq.removeEventListener("change", onPrefs);
    };
  }, []);

  const markStale = useCallback((path: string) => {
    setTabs((prev) => prev.map((t) => t.path === path && !t.stale ? { ...t, stale: true } : t));
  }, []);

  /** Only explicit, confirmed reloads can discard a draft. Never replace newer keystrokes. */
  const reloadPath = useCallback(async (path: string, explicit = true) => {
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!canReload(tab, explicit, true)) return;
    if (tab?.dirty) {
      const before = versions.current.get(path);
      if (!await confirmAction({ title: "重新加载文件？", description: `将丢弃 ${baseName(path)} 尚未保存的修改。`,
        confirmLabel: "丢弃并重载", tone: "danger" })) return;
      if (versions.current.get(path) !== before || !tabsRef.current.includes(tab) || activePathRef.current !== path) return;
    }
    const version = touch(path);
    try {
      const res = await daemonRpc.request<FsReadResult>("fs.read", { path });
      const current = tabsRef.current.find((t) => t.path === path);
      if (!canReload(current, explicit, versions.current.get(path) === version)) return;
      if (activePathRef.current !== path || (!current?.binary && !editorRef.current)) {
        markStale(path);
        return;
      }
      if (!res.binary) {
        editorRef.current?.setValue(res.content);
        setLivePreviewDrafts((prev) => {
          if (!(path in prev)) return prev;
          const next = { ...prev };
          delete next[path];
          return next;
        });
      }
      setTabs((prev) =>
        prev.map((t) =>
          t.path === path
            ? { ...t, content: res.content, size: res.size, mtime: res.mtime, truncated: res.truncated, binary: res.binary, dirty: false, stale: false }
            : t
        )
      );
      if (explicit) flash(`已重载 ${baseName(path)}（${res.size} 字节）`);
    } catch (err) {
      if (versions.current.get(path) === version) setError(err instanceof Error ? err.message : String(err));
    }
  }, [confirmAction, markStale, touch]);

  // Coalesce notifications before issuing RPCs. React can replay state updaters;
  // never perform directory reads from inside one.
  useEffect(() => {
    if (disabled) return;
    let disposed = false;
    const dirs = new Set<string>();
    const changedTabs = new Set<string>();
    const batch = createRefreshBatch(async () => {
      const pending = [...dirs];
      const paths = [...changedTabs];
      dirs.clear();
      changedTabs.clear();
      const active = activePathRef.current;
      const tab = tabsRef.current.find((t) => t.path === active);
      const reload = tab && !tab.dirty && paths.includes(tab.path) && editorRef.current
        ? reloadPath(tab.path, false) : undefined;
      const refresh = refreshGitStatus();
      for (const dir of pending) {
        if (disposed) break;
        await loadDir(dir);
      }
      await Promise.all([refresh, reload]);
    });
    const off = daemonRpc.onEvent((ev) => {
      const type = String(ev.type ?? "");
      if (type === "git.changed" || type === "task.finished" || type === "worktree.changed") {
        batch.request();
        return;
      }
      if (type !== "fs.changed") return;
      const changed = String(ev.path ?? "");
      if (!changed) return;
      const tab = tabsRef.current.find((t) => t.path === changed);
      if (tab && !changedTabs.has(changed)) {
        changedTabs.add(changed);
        markStale(changed);
      }
      if (!belongsToRoot(changed, activeRoot)) {
        if (tab) batch.request();
        return;
      }
      // Only the closest loaded parent lists the changed entry.
      for (let dir = parentDir(changed); dir; dir = parentDir(dir)) {
        if (treeRef.current[dir]) {
          dirs.add(dir);
          break;
        }
      }
      batch.request();
    });
    return () => {
      disposed = true;
      batch.dispose();
      off();
    };
  }, [activeRoot, disabled, loadDir, markStale, reloadPath, refreshGitStatus]);

  /** 新提议自动打开审阅（每个 approvalId 只强开一次）；提议消失后退出审阅 */
  useEffect(() => {
    const list = proposals ?? [];
    const fresh = list.filter((p) => !seenProposals.current.has(p.approvalId));
    for (const p of list) seenProposals.current.add(p.approvalId);
    if (fresh.length > 0) setReviewId(fresh[fresh.length - 1].approvalId);
    else if (reviewId && !list.some((p) => p.approvalId === reviewId)) setReviewId(null);
  }, [proposals, reviewId]);

  /** 手动引入的目录仅用于本机编辑器，不改变任务授权。 */
  const addRoots = async (paths: string[]) => {
    const added: string[] = [];
    setError(null);
    for (const path of uniqueFolders(paths)) {
      try {
        await daemonRpc.request<FsEntry[]>("fs.list", { path });
        added.push(path);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
    if (added.length) {
      setEditorFolders(prev => ({
        primary: defaultRoot,
        paths: uniqueFolders([...(prev.primary === defaultRoot ? prev.paths : []), ...(!defaultRoot ? [activeRoot] : []), ...added])
      }));
      setActiveRoot(added[0]);
    }
  };

  const pickFolder = async () => {
    try {
      const picked = await pickFolders();
      if (picked) await addRoots(picked);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleDir = (dir: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) next.delete(dir);
      else {
        next.add(dir);
        if (!tree[dir]) void loadDir(dir);
      }
      return next;
    });
  };

  const selectTab = useCallback((path: string) => {
    ++openSequence.current;
    setReviewId(null);
    const tab = tabsRef.current.find(t => t.path === path);
    const root = rootForTab(path);
    if (root) setActiveRoot(root);
    setActivePath(path);
    if (tab?.stale && !tab.dirty) void reloadPath(path, false);
  }, [reloadPath, rootForTab]);

  const openFiles = useCallback(async (paths: string[]) => {
    const sequence = ++openSequence.current;
    setError(null);
    const existing = new Set(tabsRef.current.map(t => t.path));
    const pending = [...new Set(paths)].filter(path => !existing.has(path));
    try {
      const results: FsReadBatchResult = pending.length > 1
        ? await daemonRpc.request("fs.readBatch", { paths: pending })
        : pending.length ? [await daemonRpc.request<FsReadResult>("fs.read", { path: pending[0] })] : [];
      const opened = new Map<string, string>();
      const files: OpenFile[] = [];
      const errors: string[] = [];
      for (const [i, result] of results.entries()) {
        if ("error" in result) {
          errors.push(`${baseName(result.path)} · ${result.error}`);
          continue;
        }
        opened.set(pending[i], result.path);
        files.push({ ...result, dirty: false, stale: false });
      }
      // A tab might have been edited or opened by a second request while I/O was pending.
      if (files.length) setTabs(prev => {
        const next = [...prev];
        for (const file of files) if (!next.some(t => t.path === file.path)) next.push(file);
        return next;
      });
      if (sequence !== openSequence.current) return;
      for (const path of [...paths].reverse()) {
        const focus = opened.get(path) ?? (tabsRef.current.some(t => t.path === path) ? path : undefined);
        if (focus) {
          selectTab(focus);
          break;
        }
      }
      if (errors.length) setError(errors.join(" · "));
    } catch (err) {
      if (sequence === openSequence.current) setError(err instanceof Error ? err.message : String(err));
    }
  }, [selectTab]);
  const openFile = useCallback((path: string) => openFiles([path]), [openFiles]);

  // Git / 变更审阅页的请求复用同一打开逻辑，不把外部路径加入任务授权。
  const openFileRef = useRef(openFile);
  openFileRef.current = openFile;
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<{ path?: string }>).detail;
      if (detail?.path) openFileRef.current(detail.path);
    };
    window.addEventListener("myagent:open-file", onOpen);
    return () => window.removeEventListener("myagent:open-file", onOpen);
  }, []);

  // 新的 Git / 审阅页打开请求：即使 FilesView 一直挂载也能收到
  useEffect(() => {
    if (openRequest?.path) openFileRef.current(openRequest.path);
  }, [openRequest]);

  // 从其它 Dock 标签或纯预览模式切回编辑区：容器尺寸变化，Monaco 需要重新测量尺寸
  useEffect(() => {
    if (!visible || activeViewMode === "preview") return;
    const frame = requestAnimationFrame(() => editorRef.current?.layout());
    return () => cancelAnimationFrame(frame);
  }, [visible, docked, sidebarOpen, activePath, activeViewMode, reviewProposal?.approvalId]);

  const closeTab = async (path: string) => {
    const tab = tabsRef.current.find((t) => t.path === path);
    if (tab?.dirty) {
      const before = versions.current.get(path);
      if (!await confirmAction({ title: "关闭文件？", description: `${baseName(path)} 有尚未保存的修改，关闭后将丢失。`,
        confirmLabel: "丢弃并关闭", tone: "danger" })) return;
      if (versions.current.get(path) !== before || !tabsRef.current.includes(tab)) return;
    }
    versions.current.delete(path);
    releaseModel(path);
    setTabs((prev) => {
      const index = prev.findIndex((t) => t.path === path);
      const next = prev.filter((t) => t.path !== path);
      if (activePathRef.current === path) {
        const fallback = next[Math.max(0, index - 1)];
        setActivePath(fallback?.path ?? null);
      }
      return next;
    });
    setRenaming(false);
    setDeleteArmed(false);
  };

  const saveValue = useCallback(async (value: string) => {
    const path = activePathRef.current;
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!path || !tab || tab.binary || tab.truncated || saving || disabled) return;
    if (tab.stale) {
      const before = versions.current.get(path);
      if (!await confirmAction({ title: "覆盖磁盘上的版本？", description: `${baseName(path)} 已被其他程序修改。`,
        confirmLabel: "覆盖并保存", tone: "danger" })) return;
      if (versions.current.get(path) !== before || !tabsRef.current.includes(tab) || activePathRef.current !== path) return;
    }
    const version = touch(path);
    setSaving(true);
    setError(null);
    try {
      const res = await daemonRpc.request<{ path: string; bytes: number; mtime: number }>("fs.write", { path, content: value });
      if (versions.current.get(path) !== version) return;
      setTabs((prev) => prev.map((t) => (t.path === path ? { ...t, content: value, size: res.bytes, mtime: res.mtime, dirty: false, stale: false } : t)));
      flash(`已保存 ${baseName(path)} · ${res.bytes} 字节`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [confirmAction, saving, disabled, touch]);

  /** Monaco 每次内容变化只上报"脏"，不把全文提升到 React 状态 */
  const markDirty = useCallback(() => {
    const path = activePathRef.current;
    if (!path) return;
    touch(path);
    if (tabsRef.current.find((t) => t.path === path)?.dirty) return;
    setTabs((prev) => prev.map((t) => t.path === path ? { ...t, dirty: true } : t));
  }, [touch]);

  const createEntry = async () => {
    if (!creating || !createName.trim() || !activeRoot) return;
    const full = joinPath(activeRoot, createName.trim());
    setError(null);
    try {
      await daemonRpc.request("fs.create", { path: full, kind: creating });
      setCreating(null);
      setCreateName("");
      await loadDir(activeRoot);
      if (creating === "file") void openFile(full);
      flash(creating === "dir" ? "文件夹已创建" : "文件已创建");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const doRename = async () => {
    if (!activeTab || !renameName.trim()) return;
    const parent = parentDir(activeTab.path);
    setError(null);
    try {
      const res = await daemonRpc.request<{ path: string; newPath: string }>("fs.rename", {
        path: activeTab.path,
        newPath: joinPath(parent, renameName.trim())
      });
      versions.current.delete(res.path);
      moveModel(res.path, res.newPath);
      setTabs((prev) => prev.map((t) => (t.path === res.path ? { ...t, path: res.newPath } : t)));
      if (activePathRef.current === res.path) setActivePath(res.newPath);
      setRenaming(false);
      await loadDir(parent);
      flash("已重命名");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const doDelete = async () => {
    if (!activeTab) return;
    const path = activeTab.path;
    setError(null);
    try {
      await daemonRpc.request("fs.delete", { path, recursive: true });
      versions.current.delete(path);
      releaseModel(path);
      setTabs((prev) => prev.filter((t) => t.path !== path));
      setActivePath((cur) => (cur === path ? null : cur));
      setDeleteArmed(false);
      await loadDir(parentDir(path));
      flash("已删除");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  /** 用设置页「文件默认打开方式」配置的外部应用（留空 = 系统默认程序）打开当前文件 */
  const doOpenExternal = async () => {
    if (!activeTab) return;
    setError(null);
    try {
      await daemonRpc.request("fs.openExternal", { path: activeTab.path, app: loadPrefs().defaultFileOpener });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // 快捷键统一走注册表（设置页可重绑定）：⌘P 快速打开 / ⌘K AI 改写 / ⌘B 文件树；编辑器隐藏时不劫持
  useShortcuts(
    {
      "editor.quickOpen": () => {
        setQuickOpen(true);
        return true;
      },
      "editor.aiRewrite": (e) => {
        const target = e.target as HTMLElement | null;
        const onEditor = Boolean(target?.closest(".monaco-editor")) || Boolean(target?.closest(".editor-ai"));
        const tag = target?.tagName;
        // 改名 / 添加目录等输入框里的 ⌘K 交给输入框自己
        if (!onEditor && (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT")) return false;
        if (aiOpen || reviewProposal || !activeTab || !aiRoot || disabled || !onDispatchEdit) return false;
        openAi();
        return true;
      },
      "editor.toggleTree": () => {
        setSidebarOpen((open) => !open);
        return true;
      }
    },
    !hidden && visible
  );

  const dirtyPaths = useMemo(() => new Set(tabs.filter((t) => t.dirty).map((t) => t.path)), [tabs]);
  const openPaths = useMemo(() => new Set(tabs.map((t) => t.path)), [tabs]);

  // 侧栏分隔条拖拽：只改宽度，松手时持久化
  const onDividerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = { startX: e.clientX, startWidth: sidebarWidth };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onDividerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const delta = docked ? drag.startX - e.clientX : e.clientX - drag.startX;
    setSidebarWidth(Math.min(Math.max(drag.startWidth + delta, 180), 480));
  };
  const onDividerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidth));
    } catch {
      /* 偏好写入失败不影响使用 */
    }
  };

  const reviewCount = (proposals ?? []).length;
  // With no file selected the dock is the file browser. Keep the tree mounted when a preview opens.
  const treeOnly = docked && sidebarOpen && !activeTab && !reviewProposal && !tabs.length;
  const pendingReviews = reviewCount > 0 && (
    <button
      type="button"
      className="oc-button oc-button--compact shrink-0 justify-start gap-1.5 rounded-none bg-amber-bg px-3 text-left text-xs text-amber"
      onClick={() => setReviewId((proposals ?? [])[0].approvalId)}
    >
      <ShieldAlert size={13} />
      待审阅 {reviewCount} 处 Agent 改动
    </button>
  );

  /** AI 改写的模型选择器：与任务输入框同一个模型池 */
  const modelPickerNode = (
    <TaskModelPicker title="选择改写所用模型（与任务输入框同一个模型池）"
      label={aiModelLabel} modelId={aiModelId} models={models} taskModels={taskModels}
      onChange={pickAiModel} onManage={onManageModels} />
  );

  const sidebarNode = sidebarOpen ? (
    <>
      {docked && !treeOnly && (
        <div
          className="oc-tree-divider h-full w-1 shrink-0 cursor-col-resize bg-transparent hover:bg-amber-border"
          onPointerDown={onDividerDown}
          onPointerMove={onDividerMove}
          onPointerUp={onDividerUp}
          title="拖拽调整文件树宽度"
        />
      )}
      <EditorSidebar
        width={docked ? Math.min(sidebarWidth, 240) : sidebarWidth}
        side={docked ? "right" : "left"}
        roots={roots}
        activeRoot={activeRoot}
        onSelectRoot={setActiveRoot}
        tree={tree}
        expanded={expanded}
        loadingDir={loadingDir}
        activePath={reviewProposal ? null : activePath}
        dirtyPaths={dirtyPaths}
        openPaths={openPaths}
        gitStatusFor={gitStatusFor}
        showHidden={showHidden}
        onToggleHidden={toggleHiddenFiles}
        disabled={disabled}
        creating={creating}
        createName={createName}
        onCreateNameChange={setCreateName}
        onStartCreate={(kind) => {
          setCreating(kind);
          setCreateName("");
        }}
        onCancelCreate={() => setCreating(null)}
        onSubmitCreate={() => void createEntry()}
        onToggleDir={toggleDir}
        onOpenFile={(path) => void openFile(path)}
        onRefresh={() => activeRoot && void loadDir(activeRoot)}
        onQuickOpen={() => setQuickOpen(true)}
        onAddRoot={(path) => addRoots([path])}
        onPickFolder={pickFolder}
        onCollapse={() => setSidebarOpen(false)}
      />
      {!docked && (
        <div
          className="h-full w-1 shrink-0 cursor-col-resize bg-transparent hover:bg-amber-border"
          onPointerDown={onDividerDown}
          onPointerMove={onDividerMove}
          onPointerUp={onDividerUp}
          title="拖拽调整文件树宽度"
        />
      )}
    </>
  ) : null;

  return (
    <div data-files-docked={docked} data-tree-only={treeOnly || undefined} className="flex h-full min-h-0 min-w-0 flex-1" style={hidden ? { display: "none" } : undefined}>
      {!docked && sidebarNode}

      {treeOnly ? <>
        {pendingReviews}
        {error && <p role="alert" className="break-all px-3 py-2 text-xs text-red">{error}</p>}
        {notice && <p role="status" className="px-3 py-2 text-xs text-fg-muted">{notice}</p>}
      </> : <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
        <EditorTabBar
          tabs={tabs.map((t) => ({ path: t.path, dirty: t.dirty, stale: t.stale }))}
          activePath={reviewProposal ? null : activePath}
          onSelect={selectTab}
          onClose={closeTab}
        />

        {pendingReviews}

        {(!reviewProposal || !docked) && <EditorToolbar
          filePath={activeTab && !reviewProposal ? activeTab.path : null}
          displayPath={activeTab ? relToRoot(activeTab.path, aiRoot || parentDir(activeTab.path)) : ""}
          dirty={dirty}
          stale={Boolean(activeTab?.stale)}
          truncated={Boolean(activeTab?.truncated)}
          sizeLabel={activeTab ? `${activeTab.size}b · ${relativeTime(activeTab.mtime)}` : ""}
          reviewing={Boolean(reviewProposal)}
          compact={docked}
          onExpand={onExpand}
          onShowTree={() => setSidebarOpen(true)}
          treeOpen={sidebarOpen}
          renaming={renaming}
          renameName={renameName}
          deleteArmed={deleteArmed}
          saving={saving}
          disabled={disabled}
          binary={Boolean(activeTab?.binary)}
          aiShortcut={AI_SHORTCUT_LABEL}
          canDispatchEdit={Boolean(onDispatchEdit && aiRoot)}
          canOpenInSplit={Boolean(onOpenInSplit)}
          previewKind={activePreviewKind}
          viewMode={activeViewMode}
          onViewModeChange={setActiveFileViewMode}
          onOpenInPreviewPane={sendActiveToPreviewPane}
          onRenameNameChange={setRenameName}
          onStartRename={() => {
            setRenaming(true);
            setRenameName(baseName(activeTab?.path ?? ""));
          }}
          onSubmitRename={() => void doRename()}
          onCancelRename={() => setRenaming(false)}
          onReload={() => activeTab && void reloadPath(activeTab.path)}
          onDelete={() => void doDelete()}
          onArmDelete={() => setDeleteArmed(true)}
          onCancelDelete={() => setDeleteArmed(false)}
          onOpenInSplit={() => activeTab && onOpenInSplit?.(activeTab.path)}
          onOpenExternal={() => void doOpenExternal()}
          onOpenAi={openAi}
          onSave={() => void saveValue(editorRef.current?.getValue() ?? activeTab?.content ?? "")}
        />}

        <div className="relative min-h-0 flex-1">
          {reviewProposal && (
            <ProposalReview
              key={reviewProposal.approvalId}
              proposal={reviewProposal}
              compact={docked}
              active={visible}
              theme={theme}
              disabled={disabled}
              busy={resolving?.[reviewProposal.approvalId]}
              onResolve={(approved, content, feedback) =>
                onResolveProposal?.(reviewProposal.approvalId, approved, content, feedback)
              }
              onClose={() => setReviewId(null)}
            />
          )}
          {/* Reviewing a patch should not tear down the open editor, cursor or unsaved model. */}
          {activeTab ? (
            <div className="flex h-full min-h-0 flex-col" hidden={Boolean(reviewProposal)}>
              {activeTab.binary ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
                  <div className="text-sm font-medium text-fg">二进制文件</div>
                  <p className="text-xs text-fg-muted">{activeTab.size} 字节，不支持文本编辑。可重命名或删除。</p>
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 overflow-hidden">
                  {/* 保持 Monaco 常驻挂载，切到「预览」时只隐藏不销毁，保住撤销栈与未保存草稿 */}
                  <div
                    className={`min-h-0 min-w-0 flex-1 ${activeViewMode === "split" ? "border-r border-line" : ""}`}
                    hidden={activeViewMode === "preview"}
                  >
                    <CodeEditor
                      ref={editorRef}
                      path={activeTab.path}
                      content={activeTab.content}
                      theme={theme}
                      readOnly={disabled || activeTab.truncated}
                      onChange={markDirty}
                      onContentChange={
                        activePreviewKind && activeViewMode !== "code"
                          ? (value) =>
                              setLivePreviewDrafts((prev) =>
                                prev[activeTab.path] === value ? prev : { ...prev, [activeTab.path]: value }
                              )
                          : undefined
                      }
                      onSave={(value) => void saveValue(value)}
                      onCursor={setCursor}
                    />
                  </div>
                  {activePreviewKind && activeViewMode !== "code" && (
                    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
                      {activePreviewKind === "html" && (
                        <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-line/70 bg-subtle/40 px-3 text-[11px] text-fg-muted">
                          <span>网页原型实时预览</span>
                          <div className="flex items-center gap-1">
                            <div className="inline-flex items-center rounded-md bg-surface/80 p-0.5" role="group" aria-label="原型视口">
                              {(
                                [
                                  { id: "responsive", label: "自适应", Icon: Columns2 },
                                  { id: "desktop", label: "桌面 1280px", Icon: Monitor },
                                  { id: "tablet", label: "平板 768px", Icon: Tablet },
                                  { id: "mobile", label: "手机 390px", Icon: Smartphone }
                                ] as const
                              ).map(({ id, label, Icon }) => (
                                <button
                                  key={id}
                                  type="button"
                                  title={label}
                                  aria-pressed={htmlViewport === id}
                                  onClick={() => setHtmlViewport(id)}
                                  className={`rounded p-1 transition-colors ${
                                    htmlViewport === id ? "bg-active text-fg" : "text-fg-muted hover:text-fg"
                                  }`}
                                >
                                  <Icon size={11} />
                                </button>
                              ))}
                            </div>
                            <button
                              type="button"
                              title="刷新原型预览"
                              onClick={() => setPreviewReloadNonce((n) => n + 1)}
                              className="rounded p-1 hover:bg-hover hover:text-fg"
                            >
                              <RefreshCw size={11} />
                            </button>
                          </div>
                        </div>
                      )}
                      <div className="min-h-0 flex-1 overflow-hidden">
                        <UnifiedPreviewBody
                          kind={activePreviewKind}
                          content={activePreviewText}
                          title={baseName(activeTab.path)}
                          filePath={activeTab.path}
                          theme={previewTheme}
                          viewport={htmlViewport}
                          reloadNonce={previewReloadNonce}
                          compact={activeViewMode === "split" || docked}
                          onOpenRelativePath={(targetPath) => void openFile(targetPath)}
                          onFixErrors={(summary) =>
                            dispatchBrowserAnnotation({
                              url: `preview://${baseName(activeTab.path)} (${activeTab.path})`,
                              note: `请修复该原型运行时的以下错误：\n${summary}`
                            })
                          }
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : !reviewProposal && (
            <EditorEmptyState
              hasRoot={Boolean(activeRoot)}
              disabled={disabled}
              aiShortcut={AI_SHORTCUT_LABEL}
              onPickFolder={() => void pickFolder()}
              onQuickOpen={() => setQuickOpen(true)}
              onShowTree={() => setSidebarOpen(true)}
              treeOpen={sidebarOpen}
            />
          )}

          {aiOpen && activeTab && !reviewProposal && (
            <AiRewritePanel
              filePath={activeTab.path}
              displayPath={relToRoot(activeTab.path, aiRoot)}
              scopeText={
                aiSelection
                  ? `已选第 ${aiSelection.startLine}–${aiSelection.endLine} 行 · ${aiSelection.text.length} 字符`
                  : "未选中代码：按指令改写整个文件"
              }
              rootLabel={baseName(aiRoot) || "未选择目录"}
              instruction={aiInstruction}
              onInstructionChange={setAiInstruction}
              error={aiError}
              dirty={dirty}
              taskId={aiTaskId}
              progress={aiTaskId && visible ? getEditProgress?.(aiTaskId) : undefined}
              busy={aiBusy}
              disabled={disabled}
              canSubmit={Boolean(aiInstruction.trim()) && !aiBusy && !disabled && Boolean(aiRoot)}
              shortcut={AI_SHORTCUT_LABEL}
              modelPicker={modelPickerNode}
              onSubmit={() => void submitAi()}
              onClose={() => setAiOpen(false)}
              onOpenTask={onOpenTask}
            />
          )}
        </div>

        <EditorStatusBar
          language={activeTab ? languageLabel(languageOf(activeTab.path)) : "—"}
          cursor={cursor}
          hasFile={Boolean(activeTab)}
          modelLabel={aiModelLabel}
          notice={notice}
          error={error}
          onManageModels={onManageModels}
        />
      </div>}

      {docked && sidebarNode}

      {quickOpen && (
        <QuickOpen
          key={JSON.stringify(searchRoots)}
          roots={searchRoots}
          onClose={() => setQuickOpen(false)}
          onPick={(paths) => {
            setQuickOpen(false);
            void openFiles(paths);
          }}
        />
      )}
    </div>
  );
}
