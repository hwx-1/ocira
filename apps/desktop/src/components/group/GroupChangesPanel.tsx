import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, FileDiff, Loader2, RefreshCw, Search, X } from "lucide-react";
import { ChangeCounts, FileTypeIcon, GIT_TEXT_CLASS, gitTone } from "../../lib/file-icons";
import { pathLabels } from "../../lib/project-folders";
import { ChangeActions, MemberFilter, touchKey, VersionPicker } from "./GroupChangeMenus";
import { SettingsConfirmDialog } from "../settings/SettingsConfirmDialog";
import "../../styles/group-changes.css";
import { daemonRpc } from "../../lib/daemon-rpc";
import { highlightCode, inferHighlightLangFromPath, SYNTAX_TOKEN_CLASS } from "../../lib/code-highlight";
import {
  aggregateGroupChanges,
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
  onInspectSandbox: (botId: string, workerId: string) => void;
  onOpenTask: (taskId: string) => void;
  onRefreshWorkers: () => Promise<void>;
}

const changeLabel = { A: "新增", "?": "未跟踪", M: "修改", D: "删除", R: "重命名", "!": "冲突" };
type ReviewAction = { kind: "commit" | "apply"; snapshot: GroupWorkerDiffSnapshot };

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
 * 群聊集中「变更文件」审阅视图：
 * 把群内全部 Bot 独立 worktree 沙箱修改过的文件汇聚在一张清单里，支持按 Bot/状态筛选、
 * 标出多 Bot 修改同一文件的潜在冲突、右侧带语法高亮的统一 Diff 预览，以及一键提交/应用到主工作区。
 */
export function GroupChangesPanel({
  snapshots,
  loading,
  bots,
  disabled,
  onRefresh,
  onInspectSandbox,
  onOpenTask,
  onRefreshWorkers
}: GroupChangesPanelProps) {
  const [botFilter, setBotFilter] = useState<string>("all");
  const [includeApplied, setIncludeApplied] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selectedTouchKey, setSelectedTouchKey] = useState<string | null>(null);
  const [review, setReview] = useState<ReviewAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Count unique paths per contributor even when a Bot used multiple worktrees.
  const members = useMemo(() => {
    const byMember = new Map<string, { name: string; paths: Set<string> }>();
    for (const snap of snapshots) {
      if (!snap.botId || !snap.parsedFiles.length || (!includeApplied && snap.worktreeState !== "active")) continue;
      const entry = byMember.get(snap.botId) ?? { name: snap.botName, paths: new Set<string>() };
      for (const file of snap.parsedFiles) entry.paths.add(file.path);
      byMember.set(snap.botId, entry);
    }
    return Array.from(byMember, ([id, value]) => ({ id, name: value.name, files: value.paths.size }));
  }, [snapshots, includeApplied]);
  const member = members.some(b => b.id === botFilter) ? botFilter : "all";
  const summary = useMemo(() => aggregateGroupChanges(snapshots, { botFilter: member, includeApplied, query }),
    [snapshots, member, includeApplied, query]);
  const labels = useMemo(() => pathLabels(summary.files.map(file => file.path)), [summary.files]);

  // 自动保持选中有效文件
  useEffect(() => {
    if (summary.files.length === 0) {
      setSelectedPath(null);
      return;
    }
    if (!selectedPath || !summary.files.some((f) => f.path === selectedPath)) {
      setSelectedPath(summary.files[0].path);
    }
  }, [summary.files, selectedPath]);

  const selectedFile = useMemo(
    () => summary.files.find((f) => f.path === selectedPath) ?? summary.files[0] ?? null,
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
    return (
      selectedFile.touches.find(t => touchKey(t) === selectedTouchKey) ??
      selectedFile.touches[0] ??
      null
    );
  }, [selectedFile, selectedTouchKey]);

  const sandbox = activeTouch && snapshots.find(s => s.taskId === activeTouch.taskId && s.worker.id === activeTouch.workerId);
  // A filtered view may hide other contributors. Confirm against the complete worktree.
  const overlap = useMemo(() => {
    if (!review) return [];
    const others = new Set(snapshots.filter(s => s.worktreeState === "active" && s.taskId !== review.snapshot.taskId)
      .flatMap(s => s.parsedFiles.map(file => file.path)));
    return review.snapshot.parsedFiles.filter(file => others.has(file.path));
  }, [review, snapshots]);
  const canAct = !busy && !loading && !disabled && sandbox?.worktreeState === "active";
  const reviewCurrent = review?.snapshot === sandbox && sandbox?.worktreeState === "active";
  const confirmAction = async () => {
    if (!review || !canAct || !reviewCurrent) return;
    const { taskId, botName, branch } = review.snapshot;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (review.kind === "commit") {
        const result = await daemonRpc.request<{ branch?: string; commitSha?: string | null }>("worktree.commit", { taskId });
        const sha = result.commitSha ? " · " + result.commitSha.slice(0, 7) : "";
        setNotice("已提交到 " + (result.branch || branch || botName) + sha);
      } else {
        await daemonRpc.request("worktree.apply", { taskId });
        setNotice("已将「" + botName + "」的沙箱改动应用到主工作区");
      }
      await Promise.all([onRefresh(), onRefreshWorkers()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReview(null);
      setBusy(false);
    }
  };

  const lang = useMemo(() => inferHighlightLangFromPath(selectedFile?.path), [selectedFile?.path]);
  const rawFilePatch = useMemo(() => {
    if (!activeTouch) return "";
    return activeTouch.file.lines
      .map((l) => (l.kind === "meta" ? l.text : l.kind === "add" ? `+${l.text}` : l.kind === "del" ? `-${l.text}` : ` ${l.text}`))
      .join("\n");
  }, [activeTouch]);

  const hasHistory = snapshots.some(s => s.worktreeState !== "active" && s.parsedFiles.length > 0);
  const hasFilters = member !== "all" || Boolean(query.trim());
  const clearFilters = () => { setBotFilter("all"); setQuery(""); };
  const apply = review?.kind === "apply";

  return (
    <div className="gc-review flex min-h-0 flex-1 flex-col bg-surface">
      <header className="gc-change-bar">
        <div className="gc-change-count" aria-live="polite">
          <strong>{summary.totalFiles} 个文件</strong>
          {summary.totalFiles > 0 && <ChangeCounts additions={summary.totalAdditions} deletions={summary.totalDeletions} />}
          {summary.conflictFileCount > 0 && <span className="gc-change-overlap"
            title={summary.conflictFileCount + " 个文件有多个沙箱改动"} aria-label={summary.conflictFileCount + " 个文件有多个沙箱改动"}>
            <AlertTriangle size={13} />{summary.conflictFileCount}
          </span>}
        </div>
        <div className="gc-change-filters">
          <div className="oc-search-field">
            <Search size={14} aria-hidden />
            <input className="oc-field-inner" type="text" aria-label="按文件路径或成员筛选" placeholder="搜索文件或成员"
              value={query} onChange={e => setQuery(e.target.value)}
              onKeyDown={e => { if (!e.nativeEvent.isComposing && e.key === "Escape" && query) { e.stopPropagation(); e.preventDefault(); setQuery(""); } }} />
            {query && <button type="button" aria-label="清空搜索" onClick={() => setQuery("")}><X size={13} /></button>}
          </div>
          {members.length > 0 && <MemberFilter members={members} bots={bots} selected={member} onChange={setBotFilter} />}
          {(hasHistory || includeApplied) && <button type="button" className="oc-button" aria-pressed={!includeApplied}
            title={includeApplied ? "只看待应用的改动" : "包含已应用的改动"} onClick={() => setIncludeApplied(value => !value)}>
            {includeApplied ? "全部状态" : "仅待应用"}
          </button>}
          <button type="button" className="oc-button oc-button--icon" aria-label="刷新变更" title="刷新变更"
            disabled={loading || busy} onClick={() => void onRefresh().catch(err => setError(String(err)))}>
            <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
          </button>
        </div>
      </header>

      {(notice || error) && <div className={"gc-change-message " + (error ? "text-red" : "text-green")} role={error ? "alert" : "status"}>
        {error ? <AlertTriangle size={14} /> : <Check size={14} />}
        <span className="min-w-0 break-words">{error || notice}</span>
        <button type="button" className="oc-button oc-button--icon" aria-label="关闭提示"
          onClick={() => { setError(null); setNotice(null); }}><X size={14} /></button>
      </div>}

      {!selectedFile || !activeTouch ? (
        <div className="gc-change-empty" role="status">
          {loading ? <Loader2 size={19} className="animate-spin" /> : <FileDiff size={23} />}
          {loading ? "正在读取变更…" : hasFilters ? "没有匹配的文件" : includeApplied ? "暂无文件变更" : "暂无待应用的变更"}
          {!loading && hasFilters && <button type="button" onClick={clearFilters} className="oc-button oc-button--subtle">清除筛选</button>}
          {!loading && !hasFilters && !includeApplied && hasHistory &&
            <button type="button" className="oc-button oc-button--subtle" onClick={() => setIncludeApplied(true)}>查看历史变更</button>}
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
              return <button key={item.path} type="button" className="gc-change-file" onClick={() => setSelectedPath(item.path)}
                aria-current={item.path === selectedFile.path ? "true" : undefined}
                title={[item.path, changeLabel[item.status], authors].join("\n")}>
                <FileTypeIcon name={item.path} />
                <span className={"min-w-0 flex-1 truncate " + GIT_TEXT_CLASS[gitTone(item.status)]}>
                  <span className="sr-only">{changeLabel[item.status]} </span>{labels[index]}
                </span>
                {item.hasConflict && <span className="gc-change-overlap" title="多个沙箱修改了此文件" role="img" aria-label="多个沙箱修改了此文件">
                  <AlertTriangle size={13} />
                </span>}
                <ChangeCounts aligned additions={item.totalAdditions} deletions={item.totalDeletions} />
              </button>;
            })}
          </aside>

          <section className="gc-change-inspector" aria-label="文件差异">
            <header className="gc-change-tools">
              <span className="gc-change-path" title={selectedFile.path}><bdi>{selectedFile.path}</bdi></span>
              {selectedFile.touches.length > 1 && <ChangeCounts additions={activeTouch.additions} deletions={activeTouch.deletions} />}
              <VersionPicker current={activeTouch} touches={selectedFile.touches} bots={bots} onChange={setSelectedTouchKey} />
              {activeTouch.worktreeState === "applied" && <span className="inline-flex items-center gap-1 text-green"><Check size={13} />已应用</span>}
              {rawFilePatch && !activeTouch.file.incomplete && <CopyButton text={rawFilePatch} title="复制补丁" className="oc-button oc-button--icon" />}
              <ChangeActions file={selectedFile.path} touch={activeTouch} disabled={!canAct}
                onSandbox={onInspectSandbox} onTask={onOpenTask}
                onCommit={() => { if (sandbox && canAct) setReview({ snapshot: sandbox, kind: "commit" }); }} />
              {activeTouch.worktreeState === "active" && (
                <button type="button" className="oc-button oc-button--primary" disabled={!canAct}
                  onClick={() => { if (sandbox && canAct) setReview({ snapshot: sandbox, kind: "apply" }); }}>
                  {busy && <Loader2 size={13} className="animate-spin" />}应用沙箱
                </button>
              )}
            </header>
            <DiffBody key={selectedFile.path + ":" + touchKey(activeTouch)} file={activeTouch.file} lang={lang} />
          </section>
        </div>
      )}
      {review && <SettingsConfirmDialog open busy={busy} confirmDisabled={!reviewCurrent || !canAct}
        title={apply ? "应用整个沙箱？" : "提交沙箱变更？"}
        description={"将「" + review.snapshot.botName + "」沙箱内的 " + review.snapshot.changedFiles +
          (apply ? " 个文件变更应用到主工作区。" : " 个文件变更提交到当前分支。")}
        tone={apply ? "warn" : "primary"} confirmLabel={apply ? "确认应用" : "确认提交"}
        onCancel={() => setReview(null)} onConfirm={() => void confirmAction()}>
        <div className="grid gap-2 px-6 pt-2 text-xs leading-5 text-fg-muted">
          <span className="break-all font-code">{review.snapshot.branch || review.snapshot.worker.id}</span>
          {apply && <span className="break-all">{review.snapshot.worker.projectPath}</span>}
          {apply && overlap.length > 0 && <span className="text-amber" title={overlap.map(file => file.path).join("\n")}>
            其中 {overlap.length} 个文件也有其他沙箱的改动，请检查合并顺序。
          </span>}
          {!busy && !reviewCurrent && <span role="alert" className="text-red">变更已更新，请重新核对。</span>}
        </div>
      </SettingsConfirmDialog>}
    </div>
  );
}

const DiffBody = React.memo(function DiffBody({ file, lang }: { file: GroupAggregatedFileTouch["file"]; lang: string }) {
  return <div className="gc-change-diff" tabIndex={0} role="region" aria-label={file.path}>
    {file.incomplete && <div className="gc-change-hunk text-amber" role="status">预览不完整，请在沙箱中核对完整文件。</div>}
    {!file.incomplete && !file.lines.length && <div className="gc-change-empty">没有可预览的文本差异</div>}
    {file.lines.map((line, index) => {
      if (line.kind === "meta") return <div key={index} className="gc-change-hunk">{line.text}</div>;
      return <div key={index} className="gc-change-line" data-kind={line.kind}>
        <span>{line.oldLine ?? ""}</span><span>{line.newLine ?? ""}</span>
        <span>{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}</span>
        <code><HighlightedDiffLine text={line.text} lang={lang} /></code>
      </div>;
    })}
  </div>;
});
