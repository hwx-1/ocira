import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DropdownMenu as Menu, Popover } from "radix-ui";
import { ArrowUpRight, Ellipsis, FolderGit2, GitCommitHorizontal, GitMerge, GitPullRequest,
  History, ListTree, Loader2, MessageSquarePlus, Minus, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import type { GitFileChange, GitStatusResult } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import { ChangeCounts } from "../../lib/file-icons";
import { isLiveReview, matchReviewFile } from "../../lib/review-data";
import { buildReviewFeedback, type ReviewNote } from "../../lib/unified-diff";
import { useRepoChanges, type ChangesSource, type RepoChangesController } from "../../lib/useRepoChanges";
import type { ProjectInfo, TaskSummary } from "../../lib/workspace-types";
import { useShell } from "../../store/shell";
import { fileBaseName } from "./change-file-tree";
import { DisplayOptions, MenuItem, MenuPanel, ReviewScope, type DiffViewPrefs } from "./ReviewControls";
import { DiscardReview, ReviewNotes } from "./ReviewDialogs";
import { ReviewFile, type FileAction } from "./ReviewFile";
import { ReviewSearch } from "./ReviewSearch";
import { ReviewTree } from "./ReviewTree";
import { GitWorkflowPanel } from "./GitWorkflowPanel";
import type { Match } from "./review-lines";
import "../../styles/review.css";

const SplitReview = lazy(() => import("./SplitReview").then(module => ({ default: module.SplitReview })));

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
  /** 隐藏底部旧版 GitWorkflowPanel（当宿主如 GitCollabWorkspace 已有统一提交/合并/推送流时） */
  hideWorkflow?: boolean;
  /** 隐藏顶部重复的分支标签（当宿主顶部已渲染当前工作树上下文栏时） */
  hideBranchBadge?: boolean;
  reviewOnly?: boolean;
  noSourceMessage?: string;
  compact?: boolean;
  /** Dock 紧凑模式下展开到主区域 */
  onExpand?: () => void;
  /** 从对话流点击具体修改文件时，自动选中并定位到该文件 Diff */
  focusFileRequest?: { path: string; nonce: number } | null;
}

const DIFF_PREFS_KEY = "myagent.desktop.diffViewPrefs";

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


const EMPTY_FILES: GitFileChange[] = [];
const EMPTY_TEXT = {
  working: "没有未提交的改动", staged: "暂存区没有改动", unstaged: "没有未暂存的改动",
  turn: "上一轮没有文件改动", commit: "这次提交没有文件改动", branch: "两个分支的内容相同", base: "相对任务基线没有改动"
};
const PAGE_SIZE = 60;

function toggleSet(prev: Set<string>, key: string, add = !prev.has(key)) {
  const next = new Set(prev);
  if (add) next.add(key); else next.delete(key);
  return next;
}

export function ProjectChangesView({ projects, defaultPath, active, connected, onOpenFile, onFollowUp, tasks }: {
  projects: ProjectInfo[]; defaultPath?: string; active: boolean; connected: boolean;
  onOpenFile?: ChangesWorkspaceProps["onOpenFile"]; onFollowUp: ChangesWorkspaceProps["onFollowUp"]; tasks: TaskSummary[];
}) {
  const [chosen, setChosen] = useState({ context: defaultPath, path: defaultPath });
  const paths = Array.from(new Set([defaultPath, ...projects.map(p => p.path)].filter((p): p is string => !!p)));
  const cwd = chosen.context === defaultPath && chosen.path && paths.includes(chosen.path) ? chosen.path : paths[0];
  const source: ChangesSource | null = cwd ? { kind: "local", cwd } : null;
  const controller = useRepoChanges(source, active && connected);
  return <ChangesWorkspace controller={controller} source={source} connected={connected} tasks={tasks}
    onOpenFile={onOpenFile} onFollowUp={onFollowUp} repositoryPicker={paths.length > 1 && <>
      <Menu.Label className="rv-label">当前项目</Menu.Label>
      {paths.map(path => <MenuItem key={path} icon={FolderGit2} checked={cwd === path}
        onSelect={() => setChosen({ context: defaultPath, path })}>
        {projects.find(p => p.path === path)?.name || path.split(/[\\/]/).pop()}
      </MenuItem>)}<Menu.Separator />
    </>} />;
}

/** Keep drafts per task and comparison. An old RPC must never submit into a different task. */
export function ChangesWorkspace(props: ChangesWorkspaceProps) {
  return <ReviewWorkspace key={JSON.stringify([props.controller.sourceKey, props.reviewTaskId])} {...props} />;
}

function ReviewWorkspace(props: ChangesWorkspaceProps) {
  const { controller: c, source, connected, worktree } = props;
  const { changes, scope, key, selectedPath, setSelectedPath } = c;
  const files = changes?.files ?? EMPTY_FILES;
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [openTree, setOpenTree] = useState<boolean>();
  const [prefs, setPrefs] = useState(() => loadDiffViewPrefs(false));
  const [folded, setFolded] = useState(new Set<string>());
  const [viewed, setViewed] = useState(new Set<string>());
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [match, setMatch] = useState<Match>();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [jump, setJump] = useState<{ path: string }>();
  const [discard, setDiscard] = useState<GitFileChange>();
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [showWorkflow, setShowWorkflow] = useState(!!props.defaultShowWorkflow);
  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [drafts, setDrafts] = useState<Record<string, ReviewNote[]>>({});
  const [draft, setDraft] = useState<ReviewNote | null>(null);
  const [review, setReview] = useState(false);
  const [sending, setSending] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const lastFocus = useRef<number | undefined>(undefined);
  const context = useRef(key);
  context.current = key;
  const taskId = props.reviewTaskId === undefined ? source?.taskId ?? props.selectedTaskId : props.reviewTaskId;
  const running = worktree?.running || props.tasks?.some(t => t.id === taskId && (t.status === "running" || t.status === "queued"));
  const discarded = worktree?.state === "discarded";
  const unavailable = !source || !connected || discarded;
  const canEdit = !unavailable && !running && !props.reviewOnly && !c.isWorktree && isLiveReview(scope);
  const postPush = !!props.defaultShowWorkflow && !unavailable && !props.reviewOnly && !running;
  const canComment = !unavailable && !sending && !!taskId && scope !== "branch" && scope !== "commit";
  const noteKey = JSON.stringify([key, changes?.turnId]);
  const notes = drafts[noteKey] ?? [];
  const wide = width >= 820;
  const tree = (openTree ?? wide) && files.length > 0;
  const split = prefs.sideBySide && !searching;
  const manage = props.hideWorkflow ? undefined : (action?: "history" | "commit") =>
    useShell.getState().openGitPage({ action, cwd: c.cwd || undefined, taskId: taskId ?? undefined });
  const duplicates = useMemo(() => {
    const known = new Set<string>(), repeated = new Set<string>();
    for (const file of files) {
      const name = fileBaseName(file.path);
      if (known.has(name)) repeated.add(name);
      known.add(name);
    }
    return repeated;
  }, [files]);
  const changePrefs = (patch: Partial<DiffViewPrefs>) => {
    const next = { ...prefs, ...patch };
    saveDiffViewPrefs(next);
    setPrefs(next);
    if (patch.sideBySide) closeSearch();
  };
  const closeSearch = () => { setSearching(false); setQuery(""); setMatch(undefined); };
  const select = useCallback((path: string) => {
    setSelectedPath(path);
    setFolded(set => toggleSet(set, path, false));
    if (!wide) setOpenTree(false);
    const index = files.findIndex(file => file.path === path);
    setLimit(n => Math.max(n, index + 1));
    setJump({ path });
  }, [files, setSelectedPath, wide]);
  const focusMatch = useCallback((next?: Match) => {
    setMatch(next);
    if (next) select(next.path);
  }, [select]);

  useEffect(() => {
    if (!root.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setWidth(entry.contentRect.width);
    });
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    setFolded(new Set()); setViewed(new Set()); setLimit(PAGE_SIZE); setProblem(""); setNotice("");
    setDraft(null); setReview(false); setDiscard(undefined); closeSearch(); setShowWorkflow(!!props.defaultShowWorkflow);
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [key, changes?.turnId, props.defaultShowWorkflow]);
  useEffect(() => {
    if (!c.active) { setDiscard(undefined); setReview(false); setDraft(null); }
  }, [c.active]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 2800);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => { setStatus(null); }, [c.cwd, showWorkflow, connected]);
  useEffect(() => {
    if (!showWorkflow || !c.active || (!canEdit && !postPush)) return;
    let stale = false;
    daemonRpc.request<GitStatusResult>("git.status", { cwd: c.cwd }).then(next => {
      if (!stale) setStatus(next);
    }).catch(error => { if (!stale) { setStatus(null); setProblem(String(error)); } });
    return () => { stale = true; };
  }, [c.active, c.cwd, c.revision, showWorkflow, canEdit, postPush]);
  useEffect(() => {
    const req = props.focusFileRequest;
    if (!c.active || !req || req.nonce === lastFocus.current) return;
    if (scope !== c.initialRange.scope) { c.setRange(c.initialRange); return; }
    if (!changes || c.listLoading) return;
    lastFocus.current = req.nonce;
    const hit = matchReviewFile(files, req.path);
    if (hit) select(hit);
    else setNotice("当前范围内找不到该文件，请在文件列表中选择。");
  }, [props.focusFileRequest, c.active, c.initialRange, c.listLoading, changes, c.setRange, files, scope, select]);
  useEffect(() => {
    if (!jump || split || !scroller.current) return;
    const handle = requestAnimationFrame(() => {
      const node = Array.from(scroller.current?.querySelectorAll<HTMLElement>("[data-review-path]") ?? [])
        .find(el => el.dataset.reviewPath === jump.path);
      node?.scrollIntoView({ block: "start", inline: "nearest" });
      setJump(undefined);
    });
    return () => cancelAnimationFrame(handle);
  }, [jump, split]);

  const addNote = (note: ReviewNote) => {
    setDrafts(old => ({ ...old, [noteKey]: [...(old[noteKey] ?? []).filter(n => n.key !== note.key), note] }));
    setDraft(null);
  };
  const removeNote = (id: string) => {
    setDrafts(old => ({ ...old, [noteKey]: (old[noteKey] ?? []).filter(n => n.key !== id) }));
    if (notes.length === 1) setReview(false);
  };
  const submit = async () => {
    if (!canComment || !taskId || running || !notes.length) return;
    setSending(true); setSubmitError("");
    try {
      await props.onFollowUp(taskId, buildReviewFeedback(notes));
      setDrafts(old => ({ ...old, [noteKey]: [] }));
      if (context.current === key) { setReview(false); setNotice("已发送给 Agent"); }
    } catch (err) { setSubmitError(err instanceof Error ? err.message : String(err)); }
    finally { setSending(false); }
  };
  const operate = async (method: FileAction, targets: GitFileChange[]) => {
    if (!canEdit || c.actionBusy || !targets.length) return;
    setProblem("");
    try {
      await c.operate(method, { paths: targets.map(f => f.path) });
      if (context.current === key) setNotice(method === "git.stage" ? "已暂存 " + targets.length + " 个文件" :
        method === "git.unstage" ? "已取消暂存" : "已丢弃文件改动");
    } catch (err) { if (context.current === key) setProblem(err instanceof Error ? err.message : String(err)); }
    finally { setDiscard(undefined); }
  };
  const openFile = props.onOpenFile && source ? (path: string) =>
    props.onOpenFile?.((changes?.repoRoot ?? source.cwd).replace(/[\\/]+$/, "") + "/" + path) : undefined;
  const canStage = (file: GitFileChange) => canEdit && scope !== "staged" && !file.conflict && !!(file.untracked || file.unstaged);
  const canUnstage = (file: GitFileChange) => canEdit && scope !== "unstaged" && !file.conflict && !!file.staged;
  const unstaged = files.filter(canStage);
  const staged = files.filter(canUnstage);
  const toggleViewed = (path: string) => setViewed(prev => toggleSet(prev, path));
  const fileTree = <ReviewTree files={files} path={selectedPath} viewed={viewed} select={select}
    close={() => setOpenTree(false)} autofocus={!wide} />;

  const actions = <Menu.Root modal={false}>
    <Menu.Trigger type="button" className="rv-icon" aria-label="更多变更操作"><Ellipsis size={18} /></Menu.Trigger>
    <MenuPanel label="变更操作">
      {files.length > 0 && canEdit && manage && <MenuItem icon={GitCommitHorizontal}
        onSelect={() => manage("commit")}>提交改动…</MenuItem>}
      {!!unstaged.length && !changes?.truncated && <MenuItem icon={Plus} disabled={!!c.actionBusy}
        onSelect={() => void operate("git.stage", unstaged)}>暂存全部</MenuItem>}
      {scope === "staged" && !!staged.length && !changes?.truncated && <MenuItem icon={Minus} disabled={!!c.actionBusy}
        onSelect={() => void operate("git.unstage", staged)}>全部取消暂存</MenuItem>}
      {!files.length && manage && <MenuItem icon={History} onSelect={() => manage("history")}>查看提交记录</MenuItem>}
      {manage && <MenuItem icon={FolderGit2} onSelect={() => manage()}>工作树与分支</MenuItem>}
      {canEdit && !props.hideWorkflow && <MenuItem icon={GitPullRequest} checked={showWorkflow}
        onSelect={() => setShowWorkflow(v => !v)}>提交、推送与 PR</MenuItem>}
      {worktree?.state === "active" && scope === "base" && <>
        {worktree.onApply && <MenuItem icon={GitMerge} disabled={!!worktree.busy || !!running}
          onSelect={() => void worktree.onApply?.()}>应用到本地…</MenuItem>}
        {worktree.onDiscard && <MenuItem icon={Trash2} disabled={!!worktree.busy || !!running}
          onSelect={() => void worktree.onDiscard?.()} danger>丢弃任务工作树…</MenuItem>}
      </>}
      <Menu.Separator />
      {!!files.length && <DisplayOptions prefs={prefs} update={changePrefs} />}
      {props.repositoryPicker}
      <MenuItem icon={RefreshCw} disabled={c.listLoading} onSelect={() => { setProblem(""); void c.refresh(); }}>刷新</MenuItem>
    </MenuPanel>
  </Menu.Root>;
  const loading = c.listLoading || (!changes && !c.error && c.active);
  const hint = !connected ? "本机引擎未连接" : discarded ? "任务工作树已丢弃" :
    !source ? props.noSourceMessage || "请选择项目以查看变更" : "";
  return <div className="rv-root" ref={root} onKeyDown={event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f" && !split && files.length && !unavailable) {
      event.preventDefault();
      setSearching(true);
      root.current?.querySelector<HTMLInputElement>(".rv-search input")?.focus();
    }
  }}>
    {!unavailable && <header className="rv-bar">
      <ReviewScope controller={c} taskId={source?.taskId} onManage={manage} onError={setProblem} />
      {!!files.length && changes && <ChangeCounts additions={changes.totalAdditions} deletions={changes.totalDeletions} />}
      <div className="rv-tools">
        {!!files.length && <>
          <button className="rv-icon" title="在差异中搜索" aria-label="在差异中搜索" aria-pressed={searching}
            onClick={() => { if (searching) closeSearch(); else setSearching(true); }}><Search size={16} /></button>
          {wide ? <button className="rv-icon" title={tree ? "隐藏文件树" : "显示文件树"} aria-pressed={tree} onClick={() => setOpenTree(!tree)}>
            <ListTree size={17} /></button> :
            <Popover.Root open={tree && c.active} onOpenChange={setOpenTree}>
              <Popover.Trigger className="rv-icon" aria-label="变更文件列表" title="变更文件列表"><ListTree size={17} /></Popover.Trigger>
              <Popover.Portal><Popover.Content align="end" sideOffset={6} collisionPadding={10} className="oc-popover rv-tree-popup">
                {fileTree}
              </Popover.Content></Popover.Portal>
            </Popover.Root>}
        </>}
        {actions}
        {props.onClose && <button className="rv-icon" title="关闭审阅" onClick={props.onClose}><X size={15} /></button>}
      </div>
    </header>}
    {searching && !unavailable && <ReviewSearch c={c} query={query} update={setQuery} focus={focusMatch}
      close={closeSearch} ignoreWhitespace={prefs.ignoreWhitespace} />}
    {(problem || notice || worktree?.message || changes?.truncated) && <div className="rv-notice" data-error={!!problem} role="status">
      <span>{problem || notice || worktree?.message || "文件过多，当前仅显示部分变更。"}</span>
      {(problem || notice) && <button className="rv-icon" title="关闭提示" onClick={() => { setProblem(""); setNotice(""); }}><X size={14} /></button>}
    </div>}
    {unavailable || c.error || !files.length ? <div className="rv-empty">
      {!unavailable && loading && !c.error ? <Loader2 size={18} className="animate-spin" /> : <>
        <p>{hint || c.error || EMPTY_TEXT[scope]}</p>
        {!unavailable && <>
          {c.error && <button className="oc-button" onClick={() => void c.refresh()}>重试</button>}
          {scope !== "working" ? <button className="oc-button" onClick={() => c.setScope("working")}>查看未提交的改动</button> :
            source?.taskId && !c.error && <button className="oc-button" onClick={() => c.setScope("turn")}><History size={14} /> 查看上一轮</button>}
        </>}
      </>}
    </div> : <div className="rv-body">
      {split ? <div className="min-w-0 flex-1 overflow-hidden">
        <Suspense fallback={<div className="rv-empty">正在打开比较视图…</div>}>
          <SplitReview c={c} notes={notes} prefs={prefs} reviewed={!!selectedPath && viewed.has(selectedPath)}
            disableComments={!canComment} add={addNote} remove={removeNote} toggle={() => selectedPath && toggleViewed(selectedPath)}
            onOpen={openFile} inline={() => changePrefs({ sideBySide: false })} select={select} />
        </Suspense>
      </div> : <div ref={scroller} className="rv-scroll" tabIndex={0} aria-label="文件差异">
        {files.slice(0, limit).map((file, index) => <ReviewFile key={file.path + ":" + index} file={file} read={c.readFile} active={c.active}
          prefs={prefs} query={query} match={match?.path === file.path ? match : undefined}
          selected={selectedPath === file.path} viewed={viewed.has(file.path)} folded={folded.has(file.path)}
          duplicate={duplicates.has(fileBaseName(file.path))} notes={notes.filter(note => note.file === file.path)}
          canComment={canComment} canStage={canStage(file)} canUnstage={canUnstage(file)}
          canDiscard={canEdit && !file.conflict && scope === "working"} busy={!!c.actionBusy}
          toggleFold={() => setFolded(prev => toggleSet(prev, file.path))} toggleViewed={() => toggleViewed(file.path)}
          onFocus={() => { if (selectedPath !== file.path) c.setSelectedPath(file.path); }}
          onOpen={openFile && file.worktreeStatus !== "D" ? () => openFile(file.path) : undefined}
          onComment={note => setDraft(notes.find(n => n.key === note.key) ?? note)}
          onOperate={action => { if (action === "git.discard") setDiscard(file); else void operate(action, [file]); }}
          onCopy={() => void navigator.clipboard.writeText(file.path).then(() => setNotice("已复制文件路径")).catch(() => setProblem("无法访问剪贴板"))} />)}
        {limit < files.length && <button className="rv-gap" onClick={() => setLimit(limit + PAGE_SIZE)}>显示更多文件 · 还剩 {files.length - limit} 个</button>}
      </div>}
      {tree && wide && fileTree}
    </div>}
    {notes.length > 0 && !unavailable && <div className="rv-footer">
      <MessageSquarePlus size={15} /><span>{notes.length} 条批注{running && " · 任务结束后可发送"}</span>
      <button className="oc-button oc-button--primary" disabled={sending} onClick={() => { setReview(true); setSubmitError(""); }}>
        检查并发送 <ArrowUpRight size={14} />
      </button>
    </div>}
    {c.active && (draft || review) && <ReviewNotes key={draft?.key ?? "summary"} draft={draft} notes={notes}
      edit={setDraft} save={addNote} remove={removeNote} close={() => { if (draft) setDraft(null); else setReview(false); }}
      submit={() => void submit()} busy={sending} disabled={!!running || !canComment} error={draft ? undefined : submitError} />}
    {c.active && discard && canEdit && <DiscardReview file={discard} busy={!!c.actionBusy} cancel={() => setDiscard(undefined)}
      confirm={() => {
        if (!files.includes(discard) && JSON.stringify(files.find(f => f.path === discard.path)) !== JSON.stringify(discard)) {
          setDiscard(undefined); setProblem("文件已改变，请重新检查后再丢弃。"); return;
        }
        void operate("git.discard", [discard]);
      }} />}
    {showWorkflow && (canEdit || postPush) && source && status && <GitWorkflowPanel key={c.cwd} prOnly={postPush} cwd={c.cwd} connected={connected} status={status}
      tasks={props.tasks ?? []} selectedTaskId={taskId ?? null} onRefresh={() => c.refresh()} onFollowUp={props.onFollowUp} defaultOpen />}
  </div>;
}
