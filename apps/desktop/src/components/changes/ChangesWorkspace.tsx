import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Columns2,
  Folder,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  GitMerge,
  Inbox,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Rows2,
  Search,
  Send,
  SlidersHorizontal,
  Trash2,
  X
} from "lucide-react";
import type { GitFileChange, GitStatusResult } from "@myagent/protocol-sdk";
import { currentTheme, type EditorTheme } from "../../lib/monaco-setup";
import { buildReviewFeedback, type ReviewNote } from "../../lib/unified-diff";
import type { TaskSummary } from "../../lib/workspace-types";
import type { ChangesSource, RepoChangesController } from "../../lib/useRepoChanges";
import { useShell } from "../../store/shell";
import {
  allDirPaths,
  buildChangeTree,
  filterChangeTree,
  flattenChangeTree,
  primaryFileStatus,
  statusTone,
  type ChangeNode
} from "./change-file-tree";
import { FileDiffViewer } from "./FileDiffViewer";
import { GitWorkflowPanel } from "./GitWorkflowPanel";

interface ChangesWorkspaceProps {
  controller: RepoChangesController;
  source: ChangesSource | null;
  connected: boolean;
  tasks?: TaskSummary[];
  selectedTaskId?: string | null;
  /** 回灌目标；worktree 模式固定当前任务 */
  reviewTaskId?: string | null;
  onFollowUp: (taskId: string, prompt: string) => Promise<void>;
  onOpenFile?: (absolutePath: string) => void;
  onClose?: () => void;
  /** 任务 worktree 专有操作 */
  worktree?: {
    running?: boolean;
    state?: string | null;
    branch?: string | null;
    baseRef?: string | null;
    onApply?: () => void | Promise<void>;
    onDiscard?: () => void | Promise<void>;
    busy?: "apply" | "discard" | null;
    message?: string | null;
  };
  /** 顶部额外的仓库/任务选择器 */
  repositoryPicker?: React.ReactNode;
  defaultShowWorkflow?: boolean;
  compact?: boolean;
  /** Dock 紧凑模式下展开到主区域 */
  onExpand?: () => void;
  /** 从对话流点击具体修改文件时，自动选中并定位到该文件 Diff */
  focusFileRequest?: { path: string; nonce: number } | null;
}

const TONE_CLASS: Record<string, string> = {
  added: "text-green",
  untracked: "text-green",
  modified: "text-amber",
  deleted: "text-red",
  renamed: "text-blue",
  conflict: "text-red"
};

function fileStatusLabel(file: GitFileChange): string {
  return primaryFileStatus(file);
}

function ConfirmDiscard({ count, untracked, onCancel, onConfirm, busy }: { count: number; untracked: number; onCancel: () => void; onConfirm: () => void; busy: boolean }) {
  return (
    <div className="absolute inset-x-3 bottom-3 z-30 rounded-xl border border-red/30 bg-surface p-3 shadow-[0_12px_36px_rgba(0,0,0,0.22)]">
      <div className="flex items-start gap-2 text-xs text-fg">
        <Trash2 size={15} className="mt-0.5 shrink-0 text-red" />
        <div className="min-w-0 flex-1">
          <div className="font-medium">丢弃 {count} 个文件的改动？</div>
          <p className="mt-1 leading-5 text-fg-muted">
            已跟踪文件会恢复到 HEAD（包括暂存内容）。
            {untracked > 0 ? `另有 ${untracked} 个未跟踪文件会被永久删除，` : ""}此操作不可撤销。
          </p>
        </div>
      </div>
      <div className="mt-2.5 flex justify-end gap-2">
        <button type="button" className="rounded-full border border-line px-3 py-1 text-xs text-fg-muted hover:bg-hover" onClick={onCancel}>取消</button>
        <button type="button" className="flex items-center gap-1 rounded-full bg-red-bg px-3 py-1 text-xs text-red hover:opacity-90 disabled:opacity-50" disabled={busy} onClick={onConfirm}>
          {busy ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />} 确认丢弃
        </button>
      </div>
    </div>
  );
}

const DIFF_PREFS_KEY = "myagent.desktop.diffViewPrefs";

interface DiffViewPrefs {
  sideBySide: boolean;
  ignoreWhitespace: boolean;
  wordWrap: boolean;
}

function loadDiffViewPrefs(defaultSideBySide: boolean): DiffViewPrefs {
  const fallback: DiffViewPrefs = { sideBySide: defaultSideBySide, ignoreWhitespace: false, wordWrap: false };
  try {
    const raw = localStorage.getItem(DIFF_PREFS_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<DiffViewPrefs>;
    return {
      sideBySide: typeof parsed.sideBySide === "boolean" ? parsed.sideBySide : fallback.sideBySide,
      ignoreWhitespace: Boolean(parsed.ignoreWhitespace),
      wordWrap: Boolean(parsed.wordWrap)
    };
  } catch {
    return fallback;
  }
}

function saveDiffViewPrefs(prefs: DiffViewPrefs) {
  try {
    localStorage.setItem(DIFF_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* 隐私模式下忽略偏好持久化失败 */
  }
}

/** 共享的 IDE 式变更工作区：文件树 + Monaco Diff + 批注 + Git/Worktree 操作。 */
export function ChangesWorkspace(props: ChangesWorkspaceProps) {
  const { controller: c, source, connected, onFollowUp } = props;
  const files = useMemo(() => c.changes?.files ?? [], [c.changes?.files]);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [treeWidth, setTreeWidth] = useState(props.compact ? 220 : 250);
  const [treeVisible, setTreeVisible] = useState(true);
  const [diffPrefs, setDiffPrefs] = useState<DiffViewPrefs>(() => loadDiffViewPrefs(!props.compact));
  const [diffSettingsOpen, setDiffSettingsOpen] = useState(false);
  const diffSettingsRef = useRef<HTMLDivElement>(null);
  const [theme, setTheme] = useState<EditorTheme>(() => currentTheme());

  const updateDiffPrefs = useCallback((patch: Partial<DiffViewPrefs>) => {
    setDiffPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveDiffViewPrefs(next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!diffSettingsOpen) return;
    const onDown = (event: MouseEvent) => {
      if (diffSettingsRef.current && !diffSettingsRef.current.contains(event.target as Node)) {
        setDiffSettingsOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDiffSettingsOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [diffSettingsOpen]);
  const [viewed, setViewed] = useState<Set<string>>(new Set());
  const [notes, setNotes] = useState<ReviewNote[]>([]);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewNotice, setReviewNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [discardPaths, setDiscardPaths] = useState<string[] | null>(null);
  const dragRef = useRef<{ x: number; width: number } | null>(null);
  const setDockTab = useShell((state) => state.setDockTab);
  const setDockOpen = useShell((state) => state.setDockOpen);

  useEffect(() => {
    const onPrefs = () => setTheme(currentTheme());
    window.addEventListener("myagent:prefs-changed", onPrefs);
    return () => window.removeEventListener("myagent:prefs-changed", onPrefs);
  }, []);

  // 切换仓库/任务：查询、折叠、查看进度和草稿都不能带到另一个上下文。
  useEffect(() => {
    setQuery("");
    setCollapsed(new Set());
    setViewed(new Set());
    setNotes([]);
    setDiscardPaths(null);
    setReviewNotice(null);
    setActionError(null);
  }, [source?.kind, source?.cwd, source?.taskId, source?.baseRef]);

  // 响应外部点击具体修改文件：精确匹配或后缀匹配后立即定位到对应文件 Diff
  useEffect(() => {
    const req = props.focusFileRequest;
    if (!req?.path || files.length === 0) return;
    const normalized = req.path.replace(/\\/g, "/").replace(/^\.\//, "");
    const hit =
      files.find((f) => f.path === normalized) ??
      files.find((f) => normalized.endsWith(`/${f.path}`) || f.path.endsWith(`/${normalized}`) || f.path === normalized.split("/").pop());
    if (hit) {
      c.setSelectedPath(hit.path);
      setViewed((prev) => new Set(prev).add(hit.path));
    }
  }, [props.focusFileRequest, files, c]);

  const tree = useMemo(() => buildChangeTree(files), [files]);
  const filtered = useMemo(() => filterChangeTree(tree, query), [tree, query]);
  const rows = useMemo(() => flattenChangeTree(filtered, collapsed), [filtered, collapsed]);
  const visiblePaths = useMemo(() => {
    const list: string[] = [];
    const walk = (nodes: ChangeNode[]) => {
      for (const node of nodes) {
        if (node.kind === "file") list.push(node.path);
        else walk(node.children);
      }
    };
    walk(filtered);
    return list;
  }, [filtered]);

  const selectedIndex = c.selectedPath ? visiblePaths.indexOf(c.selectedPath) : -1;
  const totalAdditions = c.changes?.totalAdditions ?? files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
  const totalDeletions = c.changes?.totalDeletions ?? files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
  const viewedCount = files.filter((file) => viewed.has(file.path)).length;
  const noteCount = notes.length;
  const running = Boolean(props.worktree?.running);
  const discarded = props.worktree?.state === "discarded";
  const reviewTaskId = props.reviewTaskId ?? (c.isWorktree ? source?.taskId : props.selectedTaskId) ?? null;

  const toggleDir = (dir: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) next.delete(dir);
      else next.add(dir);
      return next;
    });
  };

  const selectFile = (file: GitFileChange) => {
    c.setSelectedPath(file.path);
    setViewed((prev) => new Set(prev).add(file.path));
  };

  const stepFile = (delta: number) => {
    if (selectedIndex < 0 || visiblePaths.length === 0) return;
    const next = visiblePaths[Math.min(visiblePaths.length - 1, Math.max(0, selectedIndex + delta))];
    if (next) {
      c.setSelectedPath(next);
      setViewed((prev) => new Set(prev).add(next));
    }
  };

  // 键盘 ↑/↓ 在文件树聚焦时导航；输入框/Monaco 内不劫持。
  const onTreeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return;
    if (rows.length === 0) return;
    if (event.key === "Enter") return;
    event.preventDefault();
    const filesOnly = rows.filter((row) => row.node.kind === "file");
    const currentFile = filesOnly.findIndex((row) => row.node.path === c.selectedPath);
    const next = filesOnly[Math.min(filesOnly.length - 1, Math.max(0, currentFile + (event.key === "ArrowDown" ? 1 : -1)))];
    if (next?.node.kind === "file") selectFile(next.node.file);
  };

  const runOperation = async (method: "git.stage" | "git.unstage" | "git.discard", paths?: string[], all?: boolean) => {
    setActionError(null);
    try {
      await c.operate(method, { paths, all });
      setDiscardPaths(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const requestDiscard = (paths: string[]) => {
    if (running || c.isWorktree) return;
    setActionError(null);
    setDiscardPaths(paths);
  };

  const submitReview = async () => {
    if (notes.length === 0 || !reviewTaskId || running || discarded) return;
    setReviewBusy(true);
    setReviewNotice(null);
    try {
      await onFollowUp(reviewTaskId, buildReviewFeedback(notes));
      setNotes([]);
      setReviewNotice("批注已回灌给 Agent");
    } catch (err) {
      setReviewNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setReviewBusy(false);
    }
  };

  const untrackedInDiscard = discardPaths
    ? files.filter((file) => discardPaths.includes(file.path) && file.untracked).length
    : 0;
  const discardAll = discardPaths?.length === files.length;
  const branch = c.changes?.branch ?? c.status?.branch;
  const branchLabel = props.worktree?.branch ?? branch ?? "读取中…";
  const baseRefLabel = props.worktree?.baseRef ?? source?.baseRef ?? "HEAD";

  const openFullReview = () => {
    if (!source) return;
    if (source.kind === "worktree" && source.taskId) {
      // 由 Workspace 注入主区域全屏审阅；没有注入时才退回分屏，避免在 Dock 里重复打开自己。
      if (props.onExpand) {
        props.onExpand();
        return;
      }
      useShell.getState().openInSplit({ kind: "diff", taskId: source.taskId });
    } else {
      props.onExpand?.();
    }
  };

  const treeOnRight = Boolean(props.compact);

  const treePane = treeVisible && (
    <div
      className={`relative flex h-full shrink-0 flex-col bg-sidebar/40 ${treeOnRight ? "border-l border-line" : "border-r border-line"}`}
      style={{ width: treeWidth }}
    >
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-line px-2.5">
        <Search size={13} className="shrink-0 text-fg-faint" />
        <input
          className="min-w-0 flex-1 bg-transparent text-xs text-fg outline-none placeholder:text-fg-faint"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="筛选变更文件"
        />
        {query ? (
          <button type="button" className="text-fg-faint hover:text-fg" onClick={() => setQuery("")} title="清除筛选"><X size={12} /></button>
        ) : (
          <button
            type="button"
            className="text-fg-faint hover:text-fg"
            title={collapsed.size > 0 ? "全部展开" : "全部折叠"}
            onClick={() => setCollapsed(collapsed.size > 0 ? new Set() : new Set(allDirPaths(tree)))}
          >
            <ChevronsDownUp size={13} />
          </button>
        )}
      </div>
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-line px-2.5 text-[11px] text-fg-muted">
        <span className="min-w-0 flex-1 truncate">
          {query ? `${rows.filter((row) => row.node.kind === "file").length} 个匹配文件` : `已更改 ${files.length} 个文件`}
        </span>
        {props.compact && c.isWorktree && (
          <span
            className="shrink-0 font-code text-[10px] tabular-nums text-fg-faint"
            title={`${files.length} 个文件，+${totalAdditions} −${totalDeletions}`}
          >
            <span className="text-green">+{totalAdditions}</span>
            <span className="ml-1 text-red">−{totalDeletions}</span>
          </span>
        )}
        {!c.isWorktree && (
          <button
            type="button"
            className="rounded px-1 py-0.5 text-fg-faint hover:bg-hover hover:text-fg"
            title="暂存全部"
            disabled={c.actionBusy !== null || files.length === 0}
            onClick={() => void runOperation("git.stage", undefined, true)}
          >+ 全部</button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto py-1" role="tree" aria-label="变更文件树" tabIndex={0} onKeyDown={onTreeKeyDown}>
        {rows.map(({ node, depth }) => {
          if (node.kind === "dir") {
            const open = !collapsed.has(node.path);
            return (
              <button
                key={`d:${node.path}`}
                type="button"
                role="treeitem"
                aria-expanded={open}
                className="flex h-[27px] w-full items-center gap-1 pr-2 text-left text-[12px] text-fg-muted hover:bg-hover"
                style={{ paddingLeft: 8 + depth * 13 }}
                onClick={() => toggleDir(node.path)}
              >
                {open ? <ChevronDown size={12} className="shrink-0 text-fg-faint" /> : <ChevronRight size={12} className="shrink-0 text-fg-faint" />}
                {open ? <FolderOpen size={13} className="shrink-0 text-blue/80" /> : <Folder size={13} className="shrink-0 text-fg-faint" />}
                <span className="truncate">{node.name}</span>
              </button>
            );
          }
          const file = node.file;
          const status = primaryFileStatus(file);
          const tone = statusTone(status);
          const active = c.selectedPath === node.path;
          const seen = viewed.has(node.path);
          return (
            <div
              key={`f:${node.path}`}
              className={`change-file-row group relative flex h-[28px] cursor-pointer items-center gap-1.5 pr-1.5 text-[12px] ${c.isWorktree ? "" : "has-file-actions"} ${active ? "bg-active text-fg" : "text-fg-muted hover:bg-hover"}`}
              style={{ paddingLeft: 8 + depth * 13 + 15 }}
              onClick={() => selectFile(file)}
              title={`${file.oldPath ? `${file.oldPath} → ` : ""}${file.path}`}
            >
              <span className={`w-3.5 shrink-0 text-center font-code text-[11px] ${TONE_CLASS[tone]}`}>{status}</span>
              <span className={`min-w-0 flex-1 truncate ${seen ? "opacity-65" : ""}`}>{node.name}</span>
              <span className="change-file-stats flex shrink-0 items-center gap-1">
                {(file.additions || file.deletions) && (
                  <span className="flex items-center gap-1 font-code text-[9.5px]">
                    {file.additions ? <span className="text-green">+{file.additions}</span> : null}
                    {file.deletions ? <span className="text-red">−{file.deletions}</span> : null}
                  </span>
                )}
                {seen && <Check size={11} className="shrink-0 text-fg-faint" />}
              </span>
              {!c.isWorktree && (
                <div className="change-file-actions absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded bg-surface/95 pl-1 shadow-sm">
                  <button
                    type="button"
                    className="rounded p-0.5 text-fg-muted hover:text-fg"
                    title={file.staged ? "取消暂存" : "暂存此文件"}
                    disabled={c.actionBusy !== null}
                    onClick={(event) => {
                      event.stopPropagation();
                      void runOperation(file.staged && !file.unstaged ? "git.unstage" : "git.stage", [file.path]);
                    }}
                  >
                    {file.staged && !file.unstaged ? <span className="px-0.5 text-[10px]">−</span> : <span className="px-0.5 text-[11px]">+</span>}
                  </button>
                  <button
                    type="button"
                    className="rounded p-0.5 text-fg-faint hover:text-red"
                    title="丢弃此文件改动"
                    disabled={c.actionBusy !== null || running}
                    onClick={(event) => {
                      event.stopPropagation();
                      requestDiscard([file.path]);
                    }}
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              )}
            </div>
          );
        })}
        {files.length === 0 && !c.loading && (
          <div className="px-4 py-10 text-center text-[11.5px] leading-5 text-fg-faint">
            <Inbox size={24} strokeWidth={1.4} className="mx-auto mb-2" />
            {c.error ? "读取变更失败" : c.scope === "staged" ? "暂存区还没有内容" : "没有文件变更"}
          </div>
        )}
      </div>
      <div
        className={`absolute top-0 ${treeOnRight ? "left-0" : "right-0"} h-full w-1 cursor-col-resize hover:bg-amber-border`}
        onPointerDown={(event) => {
          dragRef.current = { x: event.clientX, width: treeWidth };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!dragRef.current) return;
          const delta = treeOnRight ? dragRef.current.x - event.clientX : event.clientX - dragRef.current.x;
          setTreeWidth(Math.min(420, Math.max(180, dragRef.current.width + delta)));
        }}
        onPointerUp={() => { dragRef.current = null; }}
      />
    </div>
  );

  return (
    <div className={`relative flex h-full min-h-0 min-w-0 flex-col bg-surface ${props.compact ? "text-xs" : ""}`}>
      <div className="flex min-h-[42px] shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-line px-3 py-1.5">
        {/* 左区：仓库 / 分支 / 基线。窄面板里必须截断并裁剪溢出，
            否则「相对基线 <sha>」会盖到右侧统计与「应用 / 丢弃」按钮上。 */}
        <div className="flex min-w-[140px] flex-1 items-center gap-1.5 overflow-hidden text-[12px]">
          <GitCompareArrows size={14} className="shrink-0 text-fg-muted" />
          {props.repositoryPicker ? <div className="min-w-0 shrink [&>select]:w-full [&>select]:min-w-0">{props.repositoryPicker}</div> : null}
          <span className="flex min-w-0 items-center gap-1 font-code text-fg">
            <GitBranch size={12} className="shrink-0 text-fg-muted" />
            <span className={`min-w-0 truncate ${props.compact ? "max-w-[88px]" : "max-w-[180px]"}`} title={branchLabel}>
              {branchLabel}
            </span>
          </span>
          {c.isWorktree ? (
            <span
              className={`min-w-0 shrink truncate rounded-full bg-active px-2 py-0.5 text-[10.5px] text-fg-muted ${props.compact ? "max-w-[132px]" : "max-w-[240px]"}`}
              title={`相对基线 ${baseRefLabel}`}
            >
              相对基线 {baseRefLabel}
            </span>
          ) : (
            <select
              className="min-w-0 max-w-[110px] shrink rounded-md border border-line bg-surface px-1.5 py-0.5 text-[11px] text-fg-muted outline-none"
              value={c.scope}
              onChange={(event) => c.setScope(event.target.value as "working" | "staged")}
              title="变更范围"
            >
              <option value="working">工作区变更</option>
              <option value="staged">已暂存</option>
            </select>
          )}
        </div>
        {/* Dock 紧凑且是 worktree 时（基线标签 + 应用/丢弃 已占满），总数移到文件树头部 */}
        {(!props.compact || !c.isWorktree) && (
          <span
            className="inline-flex shrink-0 items-center gap-1 text-[11.5px] whitespace-nowrap tabular-nums text-fg-faint"
            title={`${files.length} 个文件，+${totalAdditions} −${totalDeletions}`}
          >
            <span>{files.length} 文件</span>
            <span className="text-green">+{totalAdditions}</span>
            <span className="text-red">−{totalDeletions}</span>
          </span>
        )}
        {viewedCount > 0 && !props.compact && (
          <span className="hidden shrink-0 text-[10.5px] whitespace-nowrap text-fg-faint md:inline">已看 {viewedCount}/{files.length}</span>
        )}
        {props.worktree && (
          <div className="flex shrink-0 items-center gap-1.5">
            {props.worktree.state === "active" && (
              <>
                <button
                  type="button"
                  className="flex items-center gap-1 rounded-full bg-accent px-2.5 py-1 text-[11px] text-accent-contrast disabled:opacity-45"
                  disabled={Boolean(props.worktree.busy) || running}
                  onClick={() => void props.worktree?.onApply?.()}
                  title="把任务分支变更应用到主工作区（不自动提交）"
                >
                  {props.worktree.busy === "apply" ? <Loader2 size={11} className="animate-spin" /> : <GitMerge size={11} />} 应用
                </button>
                <button
                  type="button"
                  className="flex items-center gap-1 rounded-full border border-line px-2.5 py-1 text-[11px] text-red hover:bg-red-bg disabled:opacity-45"
                  disabled={Boolean(props.worktree.busy) || running}
                  onClick={() => void props.worktree?.onDiscard?.()}
                >
                  {props.worktree.busy === "discard" ? <Loader2 size={11} className="animate-spin" /> : <Trash2 size={11} />} 丢弃
                </button>
              </>
            )}
          </div>
        )}
        {/* 差异视图设置：双栏 / 单栏 / 忽略空白字符 / 自动换行 */}
        <div ref={diffSettingsRef} className="relative shrink-0">
          <button
            type="button"
            className={`icon-btn ${diffSettingsOpen ? "bg-active text-fg" : ""}`}
            title="差异视图设置"
            aria-label="差异视图设置"
            aria-expanded={diffSettingsOpen}
            onClick={() => setDiffSettingsOpen((v) => !v)}
          >
            <SlidersHorizontal size={14} />
          </button>

          {diffSettingsOpen && (
            <div
              role="menu"
              className="fixed z-50 w-52 rounded-xl border border-line-strong bg-surface p-1.5 shadow-lg"
              style={{
                top: diffSettingsRef.current ? diffSettingsRef.current.getBoundingClientRect().bottom + 6 : 92,
                left: diffSettingsRef.current
                  ? Math.max(12, Math.min(diffSettingsRef.current.getBoundingClientRect().right - 208, window.innerWidth - 220))
                  : undefined
              }}
            >
              <button
                type="button"
                role="menuitemradio"
                aria-checked={diffPrefs.sideBySide}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                  diffPrefs.sideBySide ? "bg-active font-medium text-fg" : "text-fg hover:bg-hover"
                }`}
                onClick={() => updateDiffPrefs({ sideBySide: true })}
              >
                <Columns2 size={14} className="shrink-0 text-fg-muted" />
                <span className="flex-1">双栏</span>
                {diffPrefs.sideBySide && <Check size={13} className="shrink-0 text-fg" />}
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!diffPrefs.sideBySide}
                className={`mt-0.5 flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                  !diffPrefs.sideBySide ? "bg-active font-medium text-fg" : "text-fg hover:bg-hover"
                }`}
                onClick={() => updateDiffPrefs({ sideBySide: false })}
              >
                <Rows2 size={14} className="shrink-0 text-fg-muted" />
                <span className="flex-1">单栏</span>
                {!diffPrefs.sideBySide && <Check size={13} className="shrink-0 text-fg" />}
              </button>

              <div className="my-1.5 h-px bg-line" />

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={diffPrefs.ignoreWhitespace}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-fg hover:bg-hover"
                onClick={() => updateDiffPrefs({ ignoreWhitespace: !diffPrefs.ignoreWhitespace })}
              >
                <span>忽略空白字符</span>
                <span
                  className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                    diffPrefs.ignoreWhitespace ? "bg-accent" : "bg-active"
                  }`}
                >
                  <span
                    className={`inline-block h-3 w-3 rounded-full bg-surface shadow-xs transition-transform ${
                      diffPrefs.ignoreWhitespace ? "translate-x-3.5" : "translate-x-0.5"
                    }`}
                  />
                </span>
              </button>

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={diffPrefs.wordWrap}
                className="mt-0.5 flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-fg hover:bg-hover"
                onClick={() => updateDiffPrefs({ wordWrap: !diffPrefs.wordWrap })}
              >
                <span>自动换行</span>
                <span
                  className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                    diffPrefs.wordWrap ? "bg-accent" : "bg-active"
                  }`}
                >
                  <span
                    className={`inline-block h-3 w-3 rounded-full bg-surface shadow-xs transition-transform ${
                      diffPrefs.wordWrap ? "translate-x-3.5" : "translate-x-0.5"
                    }`}
                  />
                </span>
              </button>
            </div>
          )}
        </div>
        <button type="button" className="icon-btn" title={treeVisible ? "隐藏文件树" : "显示文件树"} onClick={() => setTreeVisible((v) => !v)}>
          <FolderOpen size={14} />
        </button>
        <button type="button" className="icon-btn" title="刷新变更" disabled={c.loading} onClick={() => void c.refresh(true)}>
          {c.loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
        </button>
        {props.compact && (
          <button type="button" className="icon-btn" title="展开为完整工作区审阅" onClick={openFullReview}>
            <ChevronsDownUp size={14} className="rotate-45" />
          </button>
        )}
        {props.onClose && <button type="button" className="icon-btn" title="关闭审阅" onClick={props.onClose}><X size={14} /></button>}
      </div>

      {(c.error || actionError || props.worktree?.message || reviewNotice) && (
        <div className={`flex shrink-0 items-center gap-2 border-b border-line px-3 py-1 text-[11px] ${c.error || actionError ? "bg-red-bg/50 text-red" : "bg-subtle text-fg-muted"}`}>
          <span className="min-w-0 flex-1 truncate" title={c.error ?? actionError ?? reviewNotice ?? props.worktree?.message ?? undefined}>
            {c.error ?? actionError ?? reviewNotice ?? props.worktree?.message}
          </span>
          {(c.error || actionError) && <button type="button" className="shrink-0 underline" onClick={() => { setActionError(null); void c.refresh(true); }}>重试</button>}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {!treeOnRight && treePane}
        <FileDiffViewer
          data={c.data}
          loading={c.loading || c.fileLoading}
          error={c.fileError}
          theme={theme}
          sideBySide={diffPrefs.sideBySide}
          ignoreWhitespace={diffPrefs.ignoreWhitespace}
          wordWrap={diffPrefs.wordWrap}
          onToggleLayout={() => updateDiffPrefs({ sideBySide: !diffPrefs.sideBySide })}
          notes={notes}
          onAddNote={(note) => setNotes((prev) => [...prev.filter((item) => item.key !== note.key), note])}
          onRemoveNote={(key) => setNotes((prev) => prev.filter((note) => note.key !== key))}
          onRetry={() => void c.refresh(true)}
          onOpenFile={props.onOpenFile && source ? (filePath) => props.onOpenFile?.(`${source.cwd.replace(/[\\/]+$/, "")}/${filePath}`) : undefined}
          onPreviousFile={() => stepFile(-1)}
          onNextFile={() => stepFile(1)}
          hasPrevious={selectedIndex > 0}
          hasNext={selectedIndex >= 0 && selectedIndex < visiblePaths.length - 1}
          disabled={running || discarded}
        />
        {treeOnRight && treePane}
      </div>

      {noteCount > 0 && (
        <div className="flex h-11 shrink-0 items-center gap-2 border-t border-amber-border bg-amber-bg/35 px-3">
          <MessageSquarePlus size={14} className="shrink-0 text-amber" />
          <span className="min-w-0 flex-1 truncate text-[11.5px] text-fg-muted">
            {running ? "任务执行中，结束后可回灌批注" : discarded ? "工作树已丢弃，无法回灌" : `已添加 ${noteCount} 条跨文件批注，按 文件:行号 结构化回灌`}
          </span>
          <button type="button" className="rounded px-2 py-1 text-[11px] text-fg-muted hover:bg-hover" onClick={() => setNotes([])} disabled={reviewBusy}>清空</button>
          <button
            type="button"
            className="flex items-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-[12px] text-accent-contrast hover:opacity-90 disabled:opacity-45"
            disabled={reviewBusy || running || discarded || !reviewTaskId}
            title={reviewTaskId ? "把批注回灌给当前任务续跑" : "请先选择一个任务作为回灌目标"}
            onClick={() => void submitReview()}
          >
            {reviewBusy ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
            回灌给 Agent（{noteCount}）
          </button>
        </div>
      )}

      {!c.isWorktree && source && (
        <GitWorkflowPanel
          cwd={source.cwd}
          connected={connected}
          status={c.status as GitStatusResult | null}
          tasks={props.tasks ?? []}
          selectedTaskId={props.selectedTaskId ?? null}
          onRefresh={() => c.refresh(true)}
          onFollowUp={onFollowUp}
          defaultOpen={props.defaultShowWorkflow}
        />
      )}

      {discardPaths && (
        <ConfirmDiscard
          count={discardPaths.length}
          untracked={untrackedInDiscard}
          busy={c.actionBusy === "git.discard"}
          onCancel={() => setDiscardPaths(null)}
          onConfirm={() => void runOperation("git.discard", discardPaths, discardAll)}
        />
      )}
    </div>
  );
}
