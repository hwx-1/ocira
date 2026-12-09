import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Loader2,
  Pencil,
  RefreshCw,
  Save,
  Search,
  Settings2,
  ShieldAlert,
  Sparkles,
  Trash2,
  X
} from "lucide-react";
import type { LogicalModel, TaskModelOption } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { currentTheme, languageLabel, languageOf, moveModel, releaseModel, type EditorTheme } from "../lib/monaco-setup";
import { MODEL_GROUPS, modelUnavailableReason, taskModelSummary } from "../lib/task-models";
import { buildEditPrompt, EDITOR_MODEL_STORAGE_KEY, type EditorSelection } from "../lib/editor-ai";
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
import { EditorTabs } from "./editor/EditorTabs";
import { QuickOpen } from "./editor/QuickOpen";
import { ProposalReview } from "./editor/ProposalReview";
import { MenuItem, Picker } from "./Picker";

interface FilesViewProps {
  projects: ProjectInfo[];
  disabled: boolean;
  /** 切到别的视图时隐藏但不卸载：保住标签页与未保存草稿 */
  hidden?: boolean;
  /** 引擎提议的文件改动（fs.writeFile 审批） */
  proposals?: FileProposal[];
  resolving?: Record<string, "approve" | "reject">;
  onResolveProposal?: (approvalId: string, approved: boolean, content?: string, feedback?: string) => void;
  /** 默认打开的工作区根（当前任务的 workspacePath） */
  defaultRoot?: string;
  /** 与任务输入框同源的逻辑模型（引擎未上报任务模型时的兜底列表） */
  models?: LogicalModel[];
  /** 与任务输入框同源的任务模型池；null 表示引擎没有上报 */
  taskModels?: TaskModelOption[] | null;
  /** 以选定目录派发一个 AI 改写任务；返回任务 ID */
  onDispatchEdit?: (input: { root: string; prompt: string; modelId: string }) => Promise<{ taskId: string }>;
  onManageModels?: () => void;
  onOpenTask?: (taskId: string) => void;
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

function isInside(child: string, dir: string): boolean {
  const base = dir.replace(/[/\\]+$/, "");
  return child === dir || child.startsWith(`${base}/`) || child.startsWith(`${base}\\`);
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
  proposals,
  resolving,
  onResolveProposal,
  defaultRoot,
  models = [],
  taskModels = null,
  onDispatchEdit,
  onManageModels,
  onOpenTask
}: FilesViewProps) {
  const [extraRoots, setExtraRoots] = useState<string[]>([]);
  const [rootInput, setRootInput] = useState("");
  const [activeRoot, setActiveRoot] = useState<string>(projects[0]?.path ?? defaultRoot ?? "");
  const [tree, setTree] = useState<Record<string, FsEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loadingDir, setLoadingDir] = useState<string | null>(null);

  const [tabs, setTabs] = useState<OpenFile[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [creating, setCreating] = useState<"file" | "dir" | null>(null);
  const [createName, setCreateName] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameName, setRenameName] = useState("");
  const [deleteArmed, setDeleteArmed] = useState(false);

  const [reviewId, setReviewId] = useState<string | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [theme, setTheme] = useState<EditorTheme>(() => currentTheme());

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
  const activePathRef = useRef<string | null>(activePath);
  const seenProposals = useRef<Set<string>>(new Set());
  tabsRef.current = tabs;
  activePathRef.current = activePath;

  const activeTab = tabs.find((t) => t.path === activePath) ?? null;
  const dirty = Boolean(activeTab?.dirty);

  /** AI 改写的派发目标：编辑器左侧选中的根，缺省用当前任务工作区 */
  const aiRoot = (activeRoot || defaultRoot || "").trim();
  const aiModelLabel = aiModelId
    ? taskModels?.find((m) => m.id === aiModelId)?.displayName
      ?? models.find((m) => m.id === aiModelId)?.displayName
      ?? "已选模型"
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
      flash("AI 改写任务已派发，改动会以 diff 出现在这里");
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

  const roots = useMemo(() => {
    const list = projects.map((p) => p.path);
    if (defaultRoot && !list.includes(defaultRoot)) list.unshift(defaultRoot);
    for (const r of extraRoots) if (!list.includes(r)) list.push(r);
    return list;
  }, [projects, extraRoots, defaultRoot]);

  // 任务切换 / 首次连上引擎后补默认根
  useEffect(() => {
    if (!activeRoot) setActiveRoot(roots[0] ?? "");
  }, [roots, activeRoot]);

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 2400);
  };

  const loadDir = useCallback(async (dir: string) => {
    setLoadingDir(dir);
    try {
      const entries = await daemonRpc.request<FsEntry[]>("fs.list", { path: dir });
      setTree((prev) => ({ ...prev, [dir]: entries }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDir(null);
    }
  }, []);

  useEffect(() => {
    if (activeRoot && !tree[activeRoot]) void loadDir(activeRoot);
  }, [activeRoot, tree, loadDir]);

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

  /** 从磁盘重读某个已打开文件（保留/丢弃草稿由调用方决定） */
  const reloadPath = useCallback(async (path: string, announce = true) => {
    try {
      const res = await daemonRpc.request<FsReadResult>("fs.read", { path });
      setTabs((prev) =>
        prev.map((t) =>
          t.path === path
            ? { ...t, content: res.content, size: res.size, mtime: res.mtime, truncated: res.truncated, binary: res.binary, dirty: false, stale: false }
            : t
        )
      );
      if (activePathRef.current === path) editorRef.current?.setValue(res.content);
      if (announce) flash(`已重载 ${baseName(path)}（${res.size} 字节）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // 其他窗口 / Agent 落盘后：刷新已加载目录；已打开文件按"是否当前 + 是否脏"决定重载还是打标
  useEffect(() => {
    return daemonRpc.onEvent((ev) => {
      if (String(ev.type ?? "") !== "fs.changed") return;
      const changed = String(ev.path ?? "");
      if (!changed) return;
      setTree((prev) => {
        for (const dir of Object.keys(prev)) if (isInside(changed, dir)) void loadDir(dir);
        return prev;
      });
      const tab = tabsRef.current.find((t) => t.path === changed);
      if (!tab) return;
      if (changed === activePathRef.current && !tab.dirty) void reloadPath(changed, false);
      else setTabs((prev) => prev.map((t) => (t.path === changed ? { ...t, stale: true } : t)));
    });
  }, [loadDir, reloadPath]);

  /** 新提议自动打开审阅（每个 approvalId 只强开一次）；提议消失后退出审阅 */
  useEffect(() => {
    const list = proposals ?? [];
    const fresh = list.filter((p) => !seenProposals.current.has(p.approvalId));
    for (const p of list) seenProposals.current.add(p.approvalId);
    if (fresh.length > 0) setReviewId(fresh[fresh.length - 1].approvalId);
    if (reviewId && !list.some((p) => p.approvalId === reviewId)) setReviewId(null);
  }, [proposals, reviewId]);

  // ⌘P / Ctrl+P 快速打开（编辑器视图隐藏时不劫持全局快捷键）
  useEffect(() => {
    if (hidden) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        setQuickOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hidden]);

  const addRoot = async () => {
    const p = rootInput.trim();
    if (!p) return;
    setError(null);
    try {
      await daemonRpc.request<FsEntry[]>("fs.list", { path: p });
      if (!roots.includes(p)) setExtraRoots((prev) => [...prev, p]);
      setActiveRoot(p);
      setRootInput("");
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

  const openFile = useCallback(async (entryPath: string) => {
    setError(null);
    setReviewId(null);
    const existing = tabsRef.current.find((t) => t.path === entryPath);
    if (existing) {
      setActivePath(entryPath);
      if (existing.stale) void reloadPath(entryPath, false);
      return;
    }
    try {
      const res = await daemonRpc.request<FsReadResult>("fs.read", { path: entryPath });
      setTabs((prev) => [
        ...prev,
        {
          path: res.path,
          content: res.content,
          binary: res.binary,
          truncated: res.truncated,
          size: res.size,
          mtime: res.mtime,
          dirty: false,
          stale: false
        }
      ]);
      setActivePath(res.path);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [reloadPath]);

  const selectTab = (path: string) => {
    setReviewId(null);
    const tab = tabsRef.current.find((t) => t.path === path);
    setActivePath(path);
    if (tab?.stale) void reloadPath(path, false);
  };

  const closeTab = (path: string) => {
    const tab = tabsRef.current.find((t) => t.path === path);
    if (tab?.dirty && !window.confirm(`${baseName(path)} 有未保存的修改，关闭后丢弃？`)) return;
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
    if (!path || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await daemonRpc.request<{ path: string; bytes: number; mtime: number }>("fs.write", { path, content: value });
      setTabs((prev) => prev.map((t) => (t.path === path ? { ...t, content: value, size: res.bytes, mtime: res.mtime, dirty: false, stale: false } : t)));
      flash(`已保存 ${baseName(path)} · ${res.bytes} 字节`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [saving]);

  /** Monaco 每次内容变化只上报"脏"，不把全文提升到 React 状态 */
  const markDirty = useCallback(() => {
    const path = activePathRef.current;
    if (!path) return;
    setTabs((prev) => prev.map((t) => (t.path === path ? (t.dirty ? t : { ...t, dirty: true }) : t)));
  }, []);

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

  const reviewProposal = (proposals ?? []).find((p) => p.approvalId === reviewId) ?? null;

  // ⌘K / Ctrl+K：对当前选区（无选区则整文件）发起 AI 改写；编辑器隐藏 / 审阅中不劫持
  useEffect(() => {
    if (hidden) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "k") return;
      const target = e.target as HTMLElement | null;
      const onEditor = Boolean(target?.closest(".monaco-editor")) || Boolean(target?.closest(".editor-ai"));
      const tag = target?.tagName;
      // 改名 / 添加目录等输入框里的 ⌘K 交给输入框自己
      if (!onEditor && (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT")) return;
      if (aiOpen || reviewProposal || !activeTab || disabled || !onDispatchEdit) return;
      e.preventDefault();
      e.stopPropagation();
      openAi();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [hidden, aiOpen, reviewProposal, activeTab, disabled, onDispatchEdit]);

  const renderDir = (dir: string, depth: number): React.ReactNode => {
    const entries = tree[dir];
    if (!entries) return null;
    return entries.map((e) => {
      const open = tabsRef.current.find((t) => t.path === e.path);
      return (
        <React.Fragment key={e.path}>
          <button
            type="button"
            className={`tree-row${activePath === e.path && !reviewProposal ? " active" : ""}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            onClick={() => (e.isDir ? toggleDir(e.path) : void openFile(e.path))}
            title={e.path}
          >
            {e.isDir ? expanded.has(e.path) ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : <span style={{ width: 12 }} />}
            {e.isDir ? <Folder size={13} color="var(--text-tertiary)" /> : <FileText size={13} color="var(--text-tertiary)" />}
            <span className="tree-name">{e.name}</span>
            {open?.dirty && <span className="tree-dirty" title="未保存" />}
            {!e.isDir && !open && <span className="tree-meta">{e.size > 1024 ? `${(e.size / 1024).toFixed(1)}k` : `${e.size}b`}</span>}
            {loadingDir === e.path && <Loader2 size={11} className="spin" />}
          </button>
          {e.isDir && expanded.has(e.path) && renderDir(e.path, depth + 1)}
        </React.Fragment>
      );
    });
  };

  const reviewCount = (proposals ?? []).length;

  return (
    <div className="files-view" style={hidden ? { display: "none" } : undefined}>
      <div className="files-tree">
        <div className="files-tree-head">
          <FolderOpen size={14} color="var(--text-secondary)" />
          <select className="dropdown-input" style={{ flex: 1 }} value={activeRoot} onChange={(e) => setActiveRoot(e.target.value)} disabled={disabled}>
            {roots.length === 0 && <option value="">先添加项目或输入目录</option>}
            {roots.map((r) => (
              <option key={r} value={r}>
                {baseName(r)}
              </option>
            ))}
          </select>
          <button type="button" className="icon-btn" title="快速打开文件（⌘P）" onClick={() => setQuickOpen(true)}>
            <Search size={12} />
          </button>
          <button type="button" className="icon-btn" title="刷新当前目录" onClick={() => activeRoot && void loadDir(activeRoot)}>
            <RefreshCw size={12} />
          </button>
        </div>
        <div className="files-root-add">
          <input
            className="dropdown-input"
            placeholder="输入本机绝对路径添加目录…"
            value={rootInput}
            onChange={(e) => setRootInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void addRoot()}
            disabled={disabled}
          />
          <button type="button" className="icon-btn" title="添加目录" onClick={() => void addRoot()} disabled={disabled}>
            <FolderPlus size={13} />
          </button>
        </div>
        <div className="files-tree-actions">
          <button type="button" className="btn" disabled={disabled || !activeRoot} onClick={() => { setCreating("file"); setCreateName(""); }}>
            <FilePlus2 size={12} />
            新建文件
          </button>
          <button type="button" className="btn" disabled={disabled || !activeRoot} onClick={() => { setCreating("dir"); setCreateName(""); }}>
            <FolderPlus size={12} />
            新建文件夹
          </button>
        </div>
        {creating && (
          <div className="files-create-row">
            <input
              className="dropdown-input"
              autoFocus
              placeholder={creating === "dir" ? "文件夹名（可含子路径）" : "文件名，如 notes.md"}
              value={createName}
              onChange={(e) => setCreateName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void createEntry()}
            />
            <button type="button" className="btn btn-primary" onClick={() => void createEntry()}>创建</button>
            <button type="button" className="icon-btn" onClick={() => setCreating(null)}><X size={12} /></button>
          </div>
        )}
        <div className="files-tree-scroll">
          {activeRoot ? renderDir(activeRoot, 0) : <div className="sidebar-empty">选择或添加一个本机目录开始浏览</div>}
        </div>
      </div>

      <div className="editor-main">
        <EditorTabs
          tabs={tabs.map((t) => ({ path: t.path, dirty: t.dirty, stale: t.stale }))}
          activePath={reviewProposal ? null : activePath}
          onSelect={selectTab}
          onClose={closeTab}
        />

        {reviewCount > 0 && (
          <button type="button" className={`review-chip${reviewProposal ? " active" : ""}`} onClick={() => setReviewId((proposals ?? [])[0].approvalId)}>
            <ShieldAlert size={13} />
            待审阅 {reviewCount} 处 Agent 改动
          </button>
        )}

        <div className="editor-toolbar">
          {activeTab && !reviewProposal ? (
            <>
              <span className="files-path" title={activeTab.path}>{relToRoot(activeTab.path, activeRoot || parentDir(activeTab.path))}</span>
              {dirty && <span className="chip chip-amber">未保存</span>}
              {activeTab.stale && <span className="chip chip-amber">磁盘已变更</span>}
              {activeTab.truncated && <span className="chip chip-amber">超限已截断</span>}
              <div className="spacer" />
              <span className="thread-time">{activeTab.size}b · {relativeTime(activeTab.mtime)}</span>
              {renaming ? (
                <>
                  <input className="dropdown-input" style={{ width: 160 }} autoFocus value={renameName} onChange={(e) => setRenameName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void doRename()} />
                  <button type="button" className="btn btn-primary" onClick={() => void doRename()}>确定</button>
                  <button type="button" className="btn" onClick={() => setRenaming(false)}>取消</button>
                </>
              ) : (
                <>
                  <button type="button" className="icon-btn" title="从磁盘重载（丢弃本地修改）" onClick={() => void reloadPath(activeTab.path)} disabled={disabled}>
                    <RefreshCw size={13} />
                  </button>
                  <button type="button" className="icon-btn" title="重命名" onClick={() => { setRenaming(true); setRenameName(baseName(activeTab.path)); }} disabled={disabled}>
                    <Pencil size={13} />
                  </button>
                  {deleteArmed ? (
                    <>
                      <button type="button" className="btn btn-danger-outline" onClick={() => void doDelete()} disabled={disabled}>确认删除</button>
                      <button type="button" className="btn" onClick={() => setDeleteArmed(false)}>取消</button>
                    </>
                  ) : (
                    <button type="button" className="icon-btn" title="删除（二次确认）" onClick={() => setDeleteArmed(true)} disabled={disabled}>
                      <Trash2 size={13} />
                    </button>
                  )}
                  <button type="button" className="btn btn-ai" onClick={openAi} disabled={disabled || !onDispatchEdit || activeTab.binary} title={`用模型池里的模型改写当前文件（${AI_SHORTCUT_LABEL}）；派发给 Agent，改动以审批 diff 呈现`}>
                    <Sparkles size={12} />
                    AI 改写
                  </button>
                  <button type="button" className="btn btn-primary" onClick={() => void saveValue(editorRef.current?.getValue() ?? activeTab.content)} disabled={disabled || !dirty || activeTab.binary || saving}>
                    {saving ? <Loader2 size={12} className="spin" /> : <Save size={12} />}
                    保存
                  </button>
                </>
              )}
            </>
          ) : reviewProposal ? (
            <>
              <ShieldAlert size={14} color="var(--amber)" />
              <span className="files-path">引擎提议改动 · 审阅中</span>
            </>
          ) : (
            <span className="files-path">未打开文件</span>
          )}
        </div>

        <div className="editor-body">
          {reviewProposal ? (
            <ProposalReview
              proposal={reviewProposal}
              theme={theme}
              disabled={disabled}
              busy={resolving?.[reviewProposal.approvalId]}
              onResolve={(approved, content, feedback) => onResolveProposal?.(reviewProposal.approvalId, approved, content, feedback)}
              onClose={() => setReviewId(null)}
            />
          ) : activeTab ? (
            activeTab.binary ? (
              <div className="chat-empty">
                <FileText size={26} color="var(--text-tertiary)" />
                <h3>二进制文件</h3>
                <p>{activeTab.size} 字节，不支持文本编辑。可重命名或删除。</p>
              </div>
            ) : (
              <CodeEditor
                ref={editorRef}
                path={activeTab.path}
                content={activeTab.content}
                theme={theme}
                readOnly={disabled}
                onChange={markDirty}
                onSave={(value) => void saveValue(value)}
                onCursor={setCursor}
              />
            )
          ) : (
            <div className="chat-empty">
              <FolderOpen size={26} color="var(--text-tertiary)" />
              <h3>编辑器</h3>
              <p>左侧选文件开始编辑：Monaco 语法高亮、多标签、⌘S 保存。Agent 提议的文件改动会在这里以左右对比出现，接受即写盘。</p>
            </div>
          )}
        </div>

        {aiOpen && activeTab && (
          <div className="editor-ai" role="dialog" aria-label="AI 改写">
            <div className="editor-ai-head">
              <Sparkles size={13} color="var(--accent)" />
              <strong>AI 改写</strong>
              <span className="editor-ai-kbd" title="快捷键">{AI_SHORTCUT_LABEL}</span>
              <span className="editor-ai-file" title={activeTab.path}>{relToRoot(activeTab.path, aiRoot)}</span>
              <button type="button" className="icon-btn" title="关闭" onClick={() => setAiOpen(false)}>
                <X size={13} />
              </button>
            </div>
            <div className="editor-ai-scope">
              {aiSelection
                ? `已选第 ${aiSelection.startLine}–${aiSelection.endLine} 行 · ${aiSelection.text.length} 字符`
                : "未选中代码：按指令改写整个文件"}
              <span className="editor-ai-scope-root" title={aiRoot}> · {baseName(aiRoot) || "未选择目录"}</span>
            </div>
            <textarea
              className="editor-ai-input"
              autoFocus
              rows={3}
              value={aiInstruction}
              placeholder="要改什么？例如：把这段 useEffect 抽成自定义 hook，并补上清理逻辑"
              onChange={(e) => setAiInstruction(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void submitAi();
                }
              }}
            />
            {aiError && <p className="editor-ai-error" role="alert">{aiError}</p>}
            {dirty && <p className="editor-ai-warn">文件有未保存修改：Agent 读到的是磁盘版本，先 ⌘S 再派发更稳妥。</p>}
            {aiTaskId && (
              <p className="editor-ai-done" role="status">
                已派发任务 <code>{aiTaskId.slice(0, 10)}</code>
                {onOpenTask && (
                  <button type="button" className="link-btn" onClick={() => onOpenTask(aiTaskId)}>查看任务</button>
                )}
              </p>
            )}
            <div className="editor-ai-bar">
              <Picker
                icon={<Sparkles size={12} />}
                label={aiModelLabel}
                alignRight
                menuClassName="task-model-menu"
                title="选择改写所用模型（与任务输入框同一个模型池）"
              >
                {(close) => (
                  <>
                    <MenuItem
                      primary="Auto"
                      sub={taskModels === null ? "由执行引擎自动选择" : "优先使用合适的低成本官方模型"}
                      selected={!aiModelId}
                      onClick={() => { pickAiModel(""); close(); }}
                    />
                    {taskModels !== null ? MODEL_GROUPS.map(({ source, label }) => (
                      <React.Fragment key={source}>
                        <div className="model-menu-heading">{label}</div>
                        {taskModels.filter((m) => m.source === source).map((m) => {
                          const reason = modelUnavailableReason(m, false);
                          return (
                            <MenuItem
                              key={m.id}
                              primary={m.displayName}
                              sub={reason ?? taskModelSummary(m)}
                              selected={m.id === aiModelId}
                              disabled={Boolean(reason)}
                              onClick={() => { pickAiModel(m.id); close(); }}
                            />
                          );
                        })}
                        {!taskModels.some((m) => m.source === source) && <div className="model-menu-empty">暂无模型</div>}
                      </React.Fragment>
                    )) : models.map((m) => (
                      <MenuItem
                        key={m.id}
                        primary={m.displayName}
                        sub={m.capabilities.join(" · ")}
                        selected={m.id === aiModelId}
                        onClick={() => { pickAiModel(m.id); close(); }}
                      />
                    ))}
                    {onManageModels && (
                      <MenuItem primary="管理模型" icon={<Settings2 size={14} />} onClick={() => { close(); onManageModels(); }} />
                    )}
                  </>
                )}
              </Picker>
              <div className="spacer" />
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void submitAi()}
                disabled={!aiInstruction.trim() || aiBusy || disabled || !aiRoot}
                title="派发给 Agent（Enter）"
              >
                {aiBusy ? <Loader2 size={12} className="spin" /> : <ArrowUp size={13} />}
                {aiBusy ? "派发中" : "派发"}
              </button>
            </div>
          </div>
        )}

        <div className="editor-status">
          <span className="status-item">{activeTab ? languageLabel(languageOf(activeTab.path)) : "—"}</span>
          <button
            type="button"
            className="status-item status-model"
            title={`编辑器 AI 模型：${aiModelLabel}（点击切换 / 发起 AI 改写）`}
            onClick={openAi}
            disabled={disabled || !activeTab || !onDispatchEdit || Boolean(activeTab.binary)}
          >
            <Sparkles size={11} />
            {aiModelLabel}
          </button>
          <span className="status-item">UTF-8</span>
          <span className="status-item">空格: 2</span>
          <div className="spacer" />
          {reviewProposal && <span className="status-item">审阅模式 · ⌘⏎ 接受 / Esc 关闭</span>}
          <span className="status-item">Ln {cursor.line}, Col {cursor.column}</span>
        </div>

        {error && <div className="chat-error">{error}</div>}
        {notice && <div className="files-notice">{notice}</div>}
      </div>

      {quickOpen && (
        <QuickOpen
          root={activeRoot}
          onClose={() => setQuickOpen(false)}
          onPick={(path) => {
            setQuickOpen(false);
            void openFile(path);
          }}
        />
      )}
    </div>
  );
}
