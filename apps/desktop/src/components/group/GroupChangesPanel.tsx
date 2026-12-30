import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  Columns2,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Layers,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Rows2,
  Search,
  Send,
  X
} from "lucide-react";
import { ChangeCounts, FileTypeIcon, GIT_TEXT_CLASS, gitTone } from "../../lib/file-icons";
import { pathLabels } from "../../lib/project-folders";
import { ChangeActions, touchKey, VersionPicker, WorktreeActions, WorktreePicker } from "./GroupChangeMenus";
import { SettingsConfirmDialog } from "../settings/SettingsConfirmDialog";
import "../../styles/group-changes.css";
import { daemonRpc } from "../../lib/daemon-rpc";
import { highlightCode, inferHighlightLangFromPath, SYNTAX_TOKEN_CLASS } from "../../lib/code-highlight";
import {
  buildSideBySideRows,
  formatDiffAnnotationsPrompt,
  type DiffLineAnnotation,
  type ParsedDiffLine
} from "../../lib/unified-diff";
import {
  aggregateGroupChanges,
  computeWorktreeOverlap,
  listGroupWorktrees,
  type GroupAggregatedFileTouch,
  type GroupWorkerDiffSnapshot
} from "../../lib/group-changes";
import type { BotInfo } from "../../lib/workspace-types";
import { CopyButton } from "../thread/Markdown";

export interface GroupChangesPanelProps {
  snapshots: GroupWorkerDiffSnapshot[];
  loading: boolean;
  bots: Map<string, BotInfo>;
  disabled?: boolean;
  onRefresh: () => Promise<void>;
  /** 打开成员工作树详情抽屉（保留 prop 名以兼容外部调用方） */
  onInspectSandbox: (botId: string, workerId: string) => void;
  onOpenTask: (taskId: string) => void;
  onRefreshWorkers: () => Promise<void>;
  /** 多分支统一整合入口：跳转到 Git 协同管理中心 */
  onOpenGitCenter?: () => void;
  /** 将行级 Diff 批注发回指定成员工作树继续修订 */
  onInstructWorker?: (workerId: string, prompt: string) => Promise<void>;
}

const changeLabel = { A: "新增", "?": "未跟踪", M: "修改", D: "删除", R: "重命名", "!": "冲突" };
type ReviewAction = { kind: "commit" | "apply" | "discard"; snapshot: GroupWorkerDiffSnapshot };
type DiffViewMode = "unified" | "split";

const DIFF_MODE_KEY = "myagent.desktop.groupDiffMode";

function loadDiffViewMode(): DiffViewMode {
  try {
    return localStorage.getItem(DIFF_MODE_KEY) === "split" ? "split" : "unified";
  } catch {
    return "unified";
  }
}

function HighlightedDiffLine({ text, lang }: { text: string; lang: string }) {
  const tokens = useMemo(() => highlightCode(text, lang), [text, lang]);
  return (
    <>
      {tokens.map((tok, i) =>
        tok.kind === "plain" ? (
          <React.Fragment key={i}>{tok.text}</React.Fragment>
        ) : (
          <span key={i} className={SYNTAX_TOKEN_CLASS[tok.kind]}>
            {tok.text}
          </span>
        )
      )}
    </>
  );
}

/**
 * 群聊集中「代码变更」审阅工作台（对标 Codex 双层审阅与交付模型）：
 * - 第一层（顶部工作树交付栏）：显式展示分支、文件数与重叠告警，所有写操作（应用到本地 / 提交分支 / 丢弃 / 统一整合）均归属分支层级，绝不伪装在单文件栏内；
 * - 第二层（文件差异检查器）：左侧文件列表 + 右侧单栏/双栏语法高亮 Diff、分支版本切换与行级批注回发。
 */
export function GroupChangesPanel({
  snapshots,
  loading,
  bots,
  disabled,
  onRefresh,
  onInspectSandbox,
  onOpenTask,
  onRefreshWorkers,
  onOpenGitCenter,
  onInstructWorker
}: GroupChangesPanelProps) {
  const [selectedWorktreeKey, setSelectedWorktreeKey] = useState<string | "all">("all");
  const [includeApplied, setIncludeApplied] = useState(false);
  const [query, setQuery] = useState("");
  const [diffMode, setDiffMode] = useState<DiffViewMode>(loadDiffViewMode);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selectedTouchKey, setSelectedTouchKey] = useState<string | null>(null);
  const [review, setReview] = useState<ReviewAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [sendingNotes, setSendingNotes] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [annotationsByWorker, setAnnotationsByWorker] = useState<Record<string, DiffLineAnnotation[]>>({});
  const [annotateTarget, setAnnotateTarget] = useState<{
    workerId: string;
    filePath: string;
    line: number;
    snippet: string;
  } | null>(null);
  const [annotateDraft, setAnnotateDraft] = useState("");

  const worktrees = useMemo(
    () => listGroupWorktrees(snapshots, { includeApplied }),
    [snapshots, includeApplied]
  );
  const activeWorktrees = useMemo(
    () => worktrees.filter(w => w.worktreeState === "active"),
    [worktrees]
  );

  // 仅存在 1 个工作树时自动聚焦（对齐 Codex 单分支直达体验）；多分支默认总览，已选分支消失时回退 all。
  const effectiveWorktreeKey: string | "all" = useMemo(() => {
    if (worktrees.length === 1) return worktrees[0].key;
    if (selectedWorktreeKey !== "all" && worktrees.some(w => w.key === selectedWorktreeKey)) {
      return selectedWorktreeKey;
    }
    return "all";
  }, [worktrees, selectedWorktreeKey]);

  const focusedWorktree = useMemo(
    () => effectiveWorktreeKey === "all" ? null : worktrees.find(w => w.key === effectiveWorktreeKey) ?? null,
    [worktrees, effectiveWorktreeKey]
  );

  const summary = useMemo(
    () => aggregateGroupChanges(snapshots, { worktreeKey: effectiveWorktreeKey, includeApplied, query }),
    [snapshots, effectiveWorktreeKey, includeApplied, query]
  );
  const labels = useMemo(() => pathLabels(summary.files.map(file => file.path)), [summary.files]);

  useEffect(() => {
    if (summary.files.length === 0) {
      setSelectedPath(null);
      return;
    }
    if (!selectedPath || !summary.files.some(f => f.path === selectedPath)) {
      setSelectedPath(summary.files[0].path);
    }
  }, [summary.files, selectedPath]);

  const selectedFile = useMemo(
    () => summary.files.find(f => f.path === selectedPath) ?? summary.files[0] ?? null,
    [summary.files, selectedPath]
  );

  useEffect(() => {
    if (!selectedFile) {
      setSelectedTouchKey(null);
      return;
    }
    const keys = selectedFile.touches.map(touchKey);
    if (!selectedTouchKey || !keys.includes(selectedTouchKey)) {
      setSelectedTouchKey(keys[0] ?? null);
    }
  }, [selectedFile, selectedTouchKey]);

  const activeTouch: GroupAggregatedFileTouch | null = useMemo(() => {
    if (!selectedFile) return null;
    return selectedFile.touches.find(t => touchKey(t) === selectedTouchKey) ?? selectedFile.touches[0] ?? null;
  }, [selectedFile, selectedTouchKey]);

  const setViewMode = (mode: DiffViewMode) => {
    setDiffMode(mode);
    try { localStorage.setItem(DIFF_MODE_KEY, mode); } catch { /* ignore storage failure */ }
  };

  // Confirm against the complete active worktree set, independent of active filters.
  const overlap = useMemo(
    () => review ? computeWorktreeOverlap(review.snapshot, snapshots) : [],
    [review, snapshots]
  );

  const canActOnFocused = !busy && !loading && !disabled && focusedWorktree?.worktreeState === "active";
  const reviewCurrent = Boolean(
    review &&
    focusedWorktree &&
    review.snapshot === focusedWorktree.snapshot &&
    focusedWorktree.worktreeState === "active"
  );

  const confirmAction = async () => {
    if (!review || !canActOnFocused || !reviewCurrent) return;
    const { taskId, botName, branch } = review.snapshot;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (review.kind === "commit") {
        const result = await daemonRpc.request<{ branch?: string; commitSha?: string | null }>("worktree.commit", { taskId });
        const sha = result.commitSha ? " · " + result.commitSha.slice(0, 7) : "";
        setNotice("已提交到任务分支 " + (result.branch || branch || botName) + sha);
      } else if (review.kind === "apply") {
        await daemonRpc.request("worktree.apply", { taskId });
        setNotice("已将分支「" + (branch || botName) + "」的改动应用到本地工作区");
      } else {
        await daemonRpc.request("worktree.discard", { taskId });
        setNotice("已丢弃分支「" + (branch || botName) + "」的工作树改动");
        setSelectedWorktreeKey("all");
      }
      await Promise.all([onRefresh(), onRefreshWorkers()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReview(null);
      setBusy(false);
    }
  };

  const activeWorkerId = activeTouch?.workerId ?? null;
  const activeWorkerAnnotations = activeWorkerId ? annotationsByWorker[activeWorkerId] ?? [] : [];
  const canAnnotate = Boolean(onInstructWorker && activeTouch && activeTouch.workerState !== "released" && !disabled);

  const saveAnnotation = () => {
    if (!annotateTarget || !annotateDraft.trim()) return;
    const entry: DiffLineAnnotation = {
      id: `${annotateTarget.filePath}:${annotateTarget.line}:${Date.now()}`,
      filePath: annotateTarget.filePath,
      line: annotateTarget.line,
      snippet: annotateTarget.snippet,
      comment: annotateDraft.trim()
    };
    setAnnotationsByWorker(prev => ({
      ...prev,
      [annotateTarget.workerId]: [...(prev[annotateTarget.workerId] ?? []), entry]
    }));
    setAnnotateTarget(null);
    setAnnotateDraft("");
  };

  const removeAnnotation = (workerId: string, id: string) => {
    setAnnotationsByWorker(prev => ({
      ...prev,
      [workerId]: (prev[workerId] ?? []).filter(item => item.id !== id)
    }));
  };

  const sendAnnotations = async () => {
    if (!onInstructWorker || !activeTouch || activeWorkerAnnotations.length === 0) return;
    setSendingNotes(true);
    setError(null);
    setNotice(null);
    try {
      await onInstructWorker(activeTouch.workerId, formatDiffAnnotationsPrompt(activeWorkerAnnotations));
      setAnnotationsByWorker(prev => ({ ...prev, [activeTouch.workerId]: [] }));
      setNotice(`已将 ${activeWorkerAnnotations.length} 条行级批注发回「${activeTouch.botName}」工作树继续修订`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingNotes(false);
    }
  };

  const lang = useMemo(() => inferHighlightLangFromPath(selectedFile?.path), [selectedFile?.path]);
  const rawFilePatch = useMemo(() => {
    if (!activeTouch) return "";
    return activeTouch.file.lines
      .map(l => (l.kind === "meta" ? l.text : l.kind === "add" ? `+${l.text}` : l.kind === "del" ? `-${l.text}` : ` ${l.text}`))
      .join("\n");
  }, [activeTouch]);

  const hasHistory = snapshots.some(s => s.worktreeState !== "active" && s.parsedFiles.length > 0);
  const hasFilters = effectiveWorktreeKey !== "all" || Boolean(query.trim());
  const clearFilters = () => { setSelectedWorktreeKey("all"); setQuery(""); };

  const dialogTitle = review?.kind === "apply"
    ? "应用分支到本地工作区？"
    : review?.kind === "commit"
      ? "提交到任务分支？"
      : "丢弃该工作树改动？";
  const dialogDescription = review
    ? review.kind === "apply"
      ? `将「${review.snapshot.botName}」工作树分支的全部 ${review.snapshot.changedFiles} 个文件变更应用到本地主工作区（不会自动推送）。`
      : review.kind === "commit"
        ? `将「${review.snapshot.botName}」工作树内的 ${review.snapshot.changedFiles} 个文件变更提交到任务分支。`
        : `将永久删除「${review.snapshot.botName}」工作树目录及分支上的 ${review.snapshot.changedFiles} 个文件改动，此操作不可撤销。`
    : "";
  const dialogConfirmLabel = review?.kind === "apply"
    ? "确认应用到本地"
    : review?.kind === "commit"
      ? "确认提交"
      : "确认丢弃";
  const dialogTone = review?.kind === "discard" ? "danger" : review?.kind === "apply" ? "warn" : "primary";

  return (
    <div className="gc-review flex min-h-0 flex-1 flex-col bg-surface">
      {/* Row 1: 变更总览与筛选 */}
      <header className="gc-change-bar">
        <div className="gc-change-count" aria-live="polite">
          <strong>{summary.totalFiles} 个文件</strong>
          {summary.totalFiles > 0 && <ChangeCounts additions={summary.totalAdditions} deletions={summary.totalDeletions} />}
          {activeWorktrees.length > 0 && (
            <span className="gc-branch-summary text-fg-muted">
              <GitBranch size={12} />{activeWorktrees.length} 个待应用分支
            </span>
          )}
          {summary.conflictFileCount > 0 && (
            <span
              className="gc-change-overlap"
              title={`${summary.conflictFileCount} 个文件被多个工作树分支同时修改`}
              aria-label={`${summary.conflictFileCount} 个文件被多个工作树分支同时修改`}
            >
              <AlertTriangle size={13} />{summary.conflictFileCount}
            </span>
          )}
        </div>
        <div className="gc-change-filters">
          <div className="oc-search-field">
            <Search size={14} aria-hidden />
            <input
              className="oc-field-inner"
              type="text"
              aria-label="按文件路径、成员或分支筛选"
              placeholder="搜索文件、成员或分支"
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => { if (!e.nativeEvent.isComposing && e.key === "Escape" && query) { e.stopPropagation(); e.preventDefault(); setQuery(""); } }}
            />
            {query && <button type="button" aria-label="清空搜索" onClick={() => setQuery("")}><X size={13} /></button>}
          </div>
          {(hasHistory || includeApplied) && (
            <button
              type="button"
              className="oc-button"
              aria-pressed={!includeApplied}
              title={includeApplied ? "仅看待应用的工作树分支" : "包含已应用的历史分支"}
              onClick={() => setIncludeApplied(value => !value)}
            >
              {includeApplied ? "全部状态" : "仅待应用"}
            </button>
          )}
          <button
            type="button"
            className="oc-button oc-button--icon"
            aria-label="刷新变更"
            title="刷新变更"
            disabled={loading || busy}
            onClick={() => void onRefresh().catch(err => setError(String(err)))}
          >
            <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
          </button>
        </div>
      </header>

      {/* Row 2: Codex 分支级工作树交付栏（显式归属分支层级，不混入单文件 Diff 工具栏） */}
      {worktrees.length > 0 && (
        <div className="gc-worktree-bar" aria-label="工作树分支交付栏">
          <div className="gc-worktree-scope">
            <WorktreePicker
              worktrees={worktrees}
              selectedKey={effectiveWorktreeKey}
              bots={bots}
              onChange={key => {
                setSelectedWorktreeKey(key);
                setAnnotateTarget(null);
              }}
            />
            {focusedWorktree ? (
              <span className="gc-worktree-meta">
                <span>{focusedWorktree.changedFiles} 文件</span>
                <ChangeCounts additions={focusedWorktree.additions} deletions={focusedWorktree.deletions} />
                {focusedWorktree.overlapPaths.length > 0 && (
                  <span
                    className="gc-change-overlap"
                    title={`与其他待应用分支有 ${focusedWorktree.overlapPaths.length} 个重叠文件，建议先核对合并顺序或使用统一整合`}
                  >
                    <AlertTriangle size={12} />{focusedWorktree.overlapPaths.length} 处重叠
                  </span>
                )}
              </span>
            ) : (
              <span className="gc-worktree-hint">
                选择具体工作树分支即可应用到本地，或直接打开 Git 协同中心统一整合
              </span>
            )}
          </div>

          <div className="gc-worktree-actions">
            {focusedWorktree ? (
              focusedWorktree.worktreeState === "active" ? (
                <>
                  {onOpenGitCenter && activeWorktrees.length > 1 && (
                    <button
                      type="button"
                      className="oc-button oc-button--subtle"
                      onClick={onOpenGitCenter}
                      title="在 Git 协同管理中心统一扫描、规划并合并多个工作树分支"
                    >
                      <Layers size={13} />统一整合
                    </button>
                  )}
                  <button
                    type="button"
                    className="oc-button oc-button--subtle"
                    disabled={!canActOnFocused}
                    onClick={() => setReview({ snapshot: focusedWorktree.snapshot, kind: "commit" })}
                    title="将当前工作树未提交修改固化到任务分支"
                  >
                    <GitCommitHorizontal size={13} />提交分支
                  </button>
                  <button
                    type="button"
                    className="oc-button oc-button--primary"
                    disabled={!canActOnFocused}
                    onClick={() => setReview({ snapshot: focusedWorktree.snapshot, kind: "apply" })}
                    title={`将分支 ${focusedWorktree.branch || focusedWorktree.workerId} 的 ${focusedWorktree.changedFiles} 个文件变更应用到本地工作区`}
                  >
                    {busy ? <Loader2 size={13} className="animate-spin" /> : <GitMerge size={13} />}
                    应用到本地
                  </button>
                  <WorktreeActions
                    worktree={focusedWorktree}
                    disabled={!canActOnFocused}
                    onInspectWorktree={onInspectSandbox}
                    onOpenTask={onOpenTask}
                    onDiscard={() => setReview({ snapshot: focusedWorktree.snapshot, kind: "discard" })}
                  />
                </>
              ) : (
                <>
                  <span className={`inline-flex items-center gap-1 text-xs ${focusedWorktree.worktreeState === "applied" ? "text-green" : "text-fg-faint"}`}>
                    {focusedWorktree.worktreeState === "applied" && <Check size={13} />}
                    {focusedWorktree.worktreeState === "applied" ? "已应用到本地" : "已丢弃"}
                  </span>
                  <WorktreeActions
                    worktree={focusedWorktree}
                    disabled
                    onInspectWorktree={onInspectSandbox}
                    onOpenTask={onOpenTask}
                    onDiscard={() => {}}
                  />
                </>
              )
            ) : (
              onOpenGitCenter && activeWorktrees.length > 0 && (
                <button
                  type="button"
                  className="oc-button oc-button--primary"
                  onClick={onOpenGitCenter}
                  title="打开 Git 协同管理中心，统一审查、提交、合并和推送全部工作树分支"
                >
                  <Layers size={13} />统一整合 ({activeWorktrees.length} 个分支)
                </button>
              )
            )}
          </div>
        </div>
      )}

      {(notice || error) && (
        <div className={"gc-change-message " + (error ? "text-red" : "text-green")} role={error ? "alert" : "status"}>
          {error ? <AlertTriangle size={14} /> : <Check size={14} />}
          <span className="min-w-0 break-words">{error || notice}</span>
          <button
            type="button"
            className="oc-button oc-button--icon"
            aria-label="关闭提示"
            onClick={() => { setError(null); setNotice(null); }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {!selectedFile || !activeTouch ? (
        <div className="gc-change-empty" role="status">
          {loading ? <Loader2 size={19} className="animate-spin" /> : <FileDiff size={23} />}
          {loading ? "正在读取变更…" : hasFilters ? "没有匹配的文件" : includeApplied ? "暂无文件变更" : "暂无待应用的分支变更"}
          {!loading && hasFilters && <button type="button" onClick={clearFilters} className="oc-button oc-button--subtle">清除筛选</button>}
          {!loading && !hasFilters && !includeApplied && hasHistory && (
            <button type="button" onClick={() => setIncludeApplied(true)} className="oc-button oc-button--subtle">查看历史变更</button>
          )}
        </div>
      ) : (
        <div className="gc-change-split">
          <aside aria-label="已修改文件" onKeyDown={event => {
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            const rows = [...event.currentTarget.querySelectorAll("button")];
            const index = rows.indexOf(event.target as HTMLButtonElement);
            const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
            if (!next) return;
            event.preventDefault();
            next.focus();
            next.click();
          }}>
            {summary.files.map((item, index) => {
              const authors = [...new Set(item.touches.map(touch => touch.botName))].join("、");
              return (
                <button
                  key={item.path}
                  type="button"
                  className="gc-change-file"
                  onClick={() => setSelectedPath(item.path)}
                  aria-current={item.path === selectedFile.path ? "true" : undefined}
                  title={[item.path, changeLabel[item.status], authors].join("\n")}
                >
                  <FileTypeIcon name={item.path} />
                  <span className={"min-w-0 flex-1 truncate " + GIT_TEXT_CLASS[gitTone(item.status)]}>
                    <span className="sr-only">{changeLabel[item.status]} </span>{labels[index]}
                  </span>
                  {item.hasConflict && (
                    <span className="gc-change-overlap" title="多个工作树分支修改了此文件" role="img" aria-label="多个工作树分支修改了此文件">
                      <AlertTriangle size={13} />
                    </span>
                  )}
                  <ChangeCounts aligned additions={item.totalAdditions} deletions={item.totalDeletions} />
                </button>
              );
            })}
          </aside>

          {/* 右侧：严格单文件作用域 Diff 检查器 */}
          <section className="gc-change-inspector" aria-label="文件差异">
            <header className="gc-change-tools">
              <span className="gc-change-path" title={selectedFile.path}><bdi>{selectedFile.path}</bdi></span>
              <ChangeCounts additions={activeTouch.additions} deletions={activeTouch.deletions} />
              <VersionPicker current={activeTouch} touches={selectedFile.touches} bots={bots} onChange={setSelectedTouchKey} />
              {effectiveWorktreeKey === "all" && worktrees.length > 1 && (
                <button
                  type="button"
                  className="oc-button oc-button--subtle"
                  onClick={() => setSelectedWorktreeKey(touchKey(activeTouch))}
                  title={`切换到「${activeTouch.botName}」的工作树分支并在顶部交付栏操作`}
                >
                  聚焦此分支
                </button>
              )}
              {activeTouch.worktreeState === "applied" && (
                <span className="inline-flex items-center gap-1 text-green"><Check size={13} />已应用</span>
              )}
              <div className="gc-diff-mode" role="group" aria-label="差异视图布局">
                <button
                  type="button"
                  className="oc-button oc-button--icon"
                  aria-pressed={diffMode === "unified"}
                  title="单栏差异视图"
                  aria-label="单栏差异视图"
                  onClick={() => setViewMode("unified")}
                >
                  <Rows2 size={14} />
                </button>
                <button
                  type="button"
                  className="oc-button oc-button--icon"
                  aria-pressed={diffMode === "split"}
                  title="双栏差异视图"
                  aria-label="双栏差异视图"
                  onClick={() => setViewMode("split")}
                >
                  <Columns2 size={14} />
                </button>
              </div>
              {rawFilePatch && !activeTouch.file.incomplete && (
                <CopyButton text={rawFilePatch} title="复制补丁" className="oc-button oc-button--icon" />
              )}
              <ChangeActions
                file={selectedFile.path}
                touch={activeTouch}
                canFocusBranch={effectiveWorktreeKey === "all" && worktrees.length > 1}
                onFocusBranch={() => setSelectedWorktreeKey(touchKey(activeTouch))}
                onInspectWorktree={onInspectSandbox}
                onTask={onOpenTask}
              />
            </header>

            {activeWorkerAnnotations.length > 0 && (
              <div className="gc-notes-bar" aria-label="待发送的行级审阅批注">
                <div className="gc-notes-head">
                  <span className="text-xs font-medium text-fg">
                    待回发批注（{activeTouch.botName} · {activeWorkerAnnotations.length} 条）
                  </span>
                  <button
                    type="button"
                    className="oc-button oc-button--primary"
                    disabled={sendingNotes || !canAnnotate}
                    onClick={() => void sendAnnotations()}
                  >
                    {sendingNotes ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                    发回修订
                  </button>
                </div>
                <ul className="gc-notes-list">
                  {activeWorkerAnnotations.map(item => (
                    <li key={item.id}>
                      <span className="font-code text-fg-muted">{item.filePath}:{item.line}</span>
                      <span className="min-w-0 flex-1 truncate">{item.comment}</span>
                      <button
                        type="button"
                        className="oc-button oc-button--icon"
                        aria-label="移除批注"
                        onClick={() => removeAnnotation(activeTouch.workerId, item.id)}
                      >
                        <X size={12} />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <DiffBody
              key={selectedFile.path + ":" + touchKey(activeTouch) + ":" + diffMode}
              file={activeTouch.file}
              lang={lang}
              mode={diffMode}
              canAnnotate={canAnnotate}
              annotateTarget={annotateTarget?.workerId === activeTouch.workerId && annotateTarget.filePath === selectedFile.path ? annotateTarget : null}
              annotateDraft={annotateDraft}
              onDraftChange={setAnnotateDraft}
              onStartAnnotate={(lineNum, snippet) => {
                setAnnotateTarget({ workerId: activeTouch.workerId, filePath: selectedFile.path, line: lineNum, snippet });
                setAnnotateDraft("");
              }}
              onSaveAnnotate={saveAnnotation}
              onCancelAnnotate={() => { setAnnotateTarget(null); setAnnotateDraft(""); }}
            />
          </section>
        </div>
      )}

      {review && (
        <SettingsConfirmDialog
          open
          busy={busy}
          confirmDisabled={!reviewCurrent || !canActOnFocused}
          title={dialogTitle}
          description={dialogDescription}
          tone={dialogTone}
          confirmLabel={dialogConfirmLabel}
          onCancel={() => setReview(null)}
          onConfirm={() => void confirmAction()}
        >
          <div className="grid gap-2 px-6 pt-2 text-xs leading-5 text-fg-muted">
            <span className="break-all font-code">{review.snapshot.branch || review.snapshot.worker.id}</span>
            {review.kind === "apply" && <span className="break-all">{review.snapshot.worker.projectPath}</span>}
            {review.kind === "apply" && overlap.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 text-amber" title={overlap.join("\n")}>
                <span>其中 {overlap.length} 个文件也有其他活跃分支的改动，请核对合并顺序。</span>
                {onOpenGitCenter && (
                  <button
                    type="button"
                    className="underline hover:text-fg"
                    onClick={() => { setReview(null); onOpenGitCenter(); }}
                  >
                    改用统一整合
                  </button>
                )}
              </div>
            )}
            {!busy && !reviewCurrent && <span role="alert" className="text-red">工作树状态已更新，请重新核对。</span>}
          </div>
        </SettingsConfirmDialog>
      )}
    </div>
  );
}

const DiffBody = React.memo(function DiffBody({
  file,
  lang,
  mode,
  canAnnotate,
  annotateTarget,
  annotateDraft,
  onDraftChange,
  onStartAnnotate,
  onSaveAnnotate,
  onCancelAnnotate
}: {
  file: GroupAggregatedFileTouch["file"];
  lang: string;
  mode: DiffViewMode;
  canAnnotate: boolean;
  annotateTarget: { line: number; snippet: string } | null;
  annotateDraft: string;
  onDraftChange: (value: string) => void;
  onStartAnnotate: (line: number, snippet: string) => void;
  onSaveAnnotate: () => void;
  onCancelAnnotate: () => void;
}) {
  const splitRows = useMemo(
    () => mode === "split" ? buildSideBySideRows(file.lines) : [],
    [file.lines, mode]
  );

  const renderAnnotateBox = (lineNum: number) => (
    <div className="gc-annotate-row">
      <span className="font-code text-[11px] text-fg-muted">L{lineNum}</span>
      <input
        type="text"
        className="oc-field min-w-0 flex-1 rounded-lg px-2 py-1 text-xs"
        placeholder="输入修改意见，将发回该成员工作树修订…"
        value={annotateDraft}
        autoFocus
        onChange={e => onDraftChange(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); onSaveAnnotate(); }
          if (e.key === "Escape") { e.preventDefault(); onCancelAnnotate(); }
        }}
      />
      <button type="button" className="oc-button oc-button--primary" disabled={!annotateDraft.trim()} onClick={onSaveAnnotate}>添加</button>
      <button type="button" className="oc-button oc-button--subtle" onClick={onCancelAnnotate}>取消</button>
    </div>
  );

  const renderSplitCell = (side: ParsedDiffLine | null, sideKind: "left" | "right") => {
    if (!side) return <div className="gc-split-cell" data-kind="empty"><span /><span /><code /></div>;
    const lineNum = sideKind === "left" ? side.oldLine : side.newLine;
    return (
      <div className="gc-split-cell" data-kind={side.kind}>
        <span>{lineNum ?? ""}</span>
        <span>{side.kind === "add" ? "+" : side.kind === "del" ? "−" : " "}</span>
        <code><HighlightedDiffLine text={side.text} lang={lang} /></code>
      </div>
    );
  };

  return (
    <div className="gc-change-diff" data-mode={mode} tabIndex={0} role="region" aria-label={file.path}>
      {file.incomplete && <div className="gc-change-hunk text-amber" role="status">预览不完整，请在工作树中核对完整文件。</div>}
      {!file.incomplete && !file.lines.length && <div className="gc-change-empty">没有可预览的文本差异</div>}
      {mode === "split" ? (
        splitRows.map((row, index) => {
          if (row.kind === "meta") return <div key={index} className="gc-change-hunk">{row.text}</div>;
          const targetLine = row.right?.newLine ?? row.left?.oldLine ?? null;
          const snippet = row.right?.text ?? row.left?.text ?? "";
          return (
            <React.Fragment key={index}>
              <div className="gc-split-row">
                {renderSplitCell(row.left, "left")}
                {renderSplitCell(row.right, "right")}
                {canAnnotate && targetLine !== null && (
                  <button
                    type="button"
                    className="gc-line-comment-btn"
                    title={`在第 ${targetLine} 行添加审阅批注`}
                    aria-label={`在第 ${targetLine} 行添加审阅批注`}
                    onClick={() => onStartAnnotate(targetLine, snippet)}
                  >
                    <MessageSquarePlus size={12} />
                  </button>
                )}
              </div>
              {annotateTarget && targetLine === annotateTarget.line && renderAnnotateBox(targetLine)}
            </React.Fragment>
          );
        })
      ) : (
        file.lines.map((line, index) => {
          if (line.kind === "meta") return <div key={index} className="gc-change-hunk">{line.text}</div>;
          const targetLine = line.newLine ?? line.oldLine;
          return (
            <React.Fragment key={index}>
              <div className="gc-change-line" data-kind={line.kind}>
                <span>{line.oldLine ?? ""}</span>
                <span>{line.newLine ?? ""}</span>
                <span>{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}</span>
                <code>
                  <HighlightedDiffLine text={line.text} lang={lang} />
                  {canAnnotate && targetLine !== null && (
                    <button
                      type="button"
                      className="gc-line-comment-btn"
                      title={`在第 ${targetLine} 行添加审阅批注`}
                      aria-label={`在第 ${targetLine} 行添加审阅批注`}
                      onClick={() => onStartAnnotate(targetLine, line.text)}
                    >
                      <MessageSquarePlus size={12} />
                    </button>
                  )}
                </code>
              </div>
              {annotateTarget && targetLine === annotateTarget.line && renderAnnotateBox(targetLine)}
            </React.Fragment>
          );
        })
      )}
    </div>
  );
});
