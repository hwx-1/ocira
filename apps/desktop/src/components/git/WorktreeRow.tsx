import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Copy,
  ExternalLink,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  RefreshCw,
  Shield,
  Trash2,
  Upload
} from "lucide-react";
import type { GitBranchView, GitWorktreeView } from "@myagent/protocol-sdk";
import { ChoiceCheck } from "../Controls";
import {
  accessReasonLabel,
  canCommitWorktree,
  canMergeBranch,
  canPushBranchLike,
  canSelectForBatchCommit,
  formatRelativeTime,
  isProtectedBranch,
  sourceLabel,
  worktreeIsClean,
  worktreeTrackedDirtyCount
} from "./git-collab-model";

interface WorktreeRowProps {
  worktree: GitWorktreeView;
  branchView?: GitBranchView;
  defaultMergeTarget: string | null;
  protectedBranches: readonly string[];
  repoIsolated: boolean;
  connected: boolean;
  selected: boolean;
  checked: boolean;
  onToggleCheck: (worktreePath: string, checked: boolean) => void;
  onSelect: (worktree: GitWorktreeView) => void;
  onOpenCommit: (worktree: GitWorktreeView) => void;
  onOpenMerge: (branch: string) => void;
  onOpenPush: (branch: string) => void;
  onOpenDiscard: (worktree: GitWorktreeView) => void;
  onRetryAccess: () => void;
  onForgetWorktree: (worktreePath: string) => void;
  onOpenTask?: (taskId: string) => void;
  onOpenInEditor?: (worktreePath: string) => void;
}

export function WorktreeRow({
  worktree,
  branchView,
  defaultMergeTarget,
  protectedBranches,
  repoIsolated,
  connected,
  selected,
  checked,
  onToggleCheck,
  onSelect,
  onOpenCommit,
  onOpenMerge,
  onOpenPush,
  onOpenDiscard,
  onRetryAccess,
  onForgetWorktree,
  onOpenTask,
  onOpenInEditor
}: WorktreeRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const inaccessible = worktree.access !== "ok";
  const isolated = repoIsolated || worktree.isolated;
  const trackedDirty = worktreeTrackedDirtyCount(worktree);
  const clean = worktreeIsClean(worktree);
  const branchProtected = isProtectedBranch(worktree.branch, protectedBranches);

  const batchRule = canSelectForBatchCommit(worktree, repoIsolated);
  const commitRule = canCommitWorktree(worktree, repoIsolated);
  const mergeRule = canMergeBranch(branchView, defaultMergeTarget, {
    repoIsolated: isolated,
    hasConflict: worktree.counts.conflict > 0 || worktree.mergeInProgress,
    busy: worktree.busy
  });
  const pushRule = canPushBranchLike(
    worktree.branch,
    worktree.counts.unpushed,
    worktree.upstream,
    worktree.counts.committed,
    {
      repoIsolated: isolated,
      accessOk: !inaccessible,
      busy: worktree.busy,
      hasConflict: worktree.counts.conflict > 0 || worktree.mergeInProgress
    }
  );
  const canDiscard = !isolated && !inaccessible && !worktree.busy && (trackedDirty > 0 || worktree.counts.untracked > 0);
  const folderName = worktree.worktreePath.split(/[\\/]/).filter(Boolean).at(-1) ?? worktree.worktreePath;
  const branchText = worktree.branch ?? `HEAD@${worktree.headSha?.slice(0, 7) ?? "detached"}`;

  // 清晰可读的主标题：主工作树展示仓库名，任务工作树优先展示任务标题，其余展示分支名
  const primaryTitle =
    worktree.source === "primary"
      ? folderName
      : worktree.taskTitle?.trim() || worktree.branch || folderName;
  const showBranchInSubtitle = primaryTitle !== branchText;

  // 仅当存在本地改动或领先提交时，才把“未设上游”作为提示展示，避免干净空工作树出现大面积黄色噪音
  const hasActionableLocalWork =
    trackedDirty > 0 || worktree.counts.untracked > 0 || (worktree.counts.committed ?? 0) > 0;
  const showNoUpstream = !inaccessible && worktree.upstream === null && hasActionableLocalWork;

  const showBatchCheckbox = batchRule.allowed || checked;
  const rowTooltip = `${primaryTitle} · ${branchText}\n${worktree.worktreePath}`;

  return (
    <div
      role="listitem"
      aria-current={selected ? "true" : undefined}
      title={rowTooltip}
      onClick={() => onSelect(worktree)}
      className={`group relative flex cursor-pointer items-start gap-2 px-3 py-2 transition-colors ${
        selected ? "bg-active/70" : "hover:bg-hover/50"
      } ${inaccessible ? "opacity-[0.8]" : ""}`}
    >
      {/* 选中态左侧 2px 指示条 */}
      {selected && <span aria-hidden className="absolute inset-y-1 left-0 w-[2px] rounded-r bg-accent" />}

      {/* 仅在工作树存在可提交改动（或已勾选）时展示批量提交勾选框 */}
      {showBatchCheckbox && (
        <div
          className="pt-0.5"
          title={batchRule.allowed ? "纳入统一提交计划" : batchRule.reason}
          onClick={(e) => e.stopPropagation()}
        >
          <ChoiceCheck
            checked={checked && batchRule.allowed}
            disabled={!connected || !batchRule.allowed}
            onChange={(next) => onToggleCheck(worktree.worktreePath, next)}
            aria-label={`选择工作树 ${primaryTitle} 用于统一提交`}
          />
        </div>
      )}

      <div className="min-w-0 flex-1">
        {/* 第一行：主身份 + 右侧核心状态 */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="min-w-0 flex-1 truncate text-left text-[12.5px] font-medium text-fg focus-visible:outline-none"
            onClick={(e) => {
              e.stopPropagation();
              onSelect(worktree);
            }}
          >
            {primaryTitle}
          </button>

          {branchProtected && (
            <span
              className="inline-flex shrink-0 items-center gap-0.5 rounded bg-amber-bg px-1 py-0.5 text-[10px] font-medium text-amber"
              title="受保护分支：合并或推送时将触发二次确认"
            >
              <Shield size={9} aria-hidden />
              受保护
            </span>
          )}

          {/* 右侧高信噪比状态信号 */}
          <div className="flex shrink-0 items-center gap-1 text-[10.5px] tabular-nums">
            {inaccessible ? (
              <span className="inline-flex items-center gap-0.5 rounded bg-red-bg px-1.5 py-0.5 font-medium text-red">
                <AlertTriangle size={10} aria-hidden />
                无法访问
              </span>
            ) : worktree.busy ? (
              <span className="inline-flex items-center gap-1 rounded bg-[var(--oc-running-bg)] px-1.5 py-0.5 font-medium text-[var(--oc-running)]">
                <Loader2 size={10} className="motion-safe:animate-spin" aria-hidden />
                执行中
              </span>
            ) : worktree.counts.conflict > 0 || worktree.mergeInProgress ? (
              <span className="inline-flex items-center gap-0.5 rounded bg-red-bg px-1.5 py-0.5 font-medium text-red">
                <AlertTriangle size={10} aria-hidden />
                冲突 {worktree.counts.conflict || 1}
              </span>
            ) : (
              <>
                {trackedDirty > 0 && (
                  <span
                    className="rounded bg-amber-bg px-1.5 py-0.5 font-medium text-amber"
                    title={`已暂存 ${worktree.counts.staged} · 未暂存 ${worktree.counts.unstaged}（不含未跟踪文件）`}
                  >
                    未提交 {trackedDirty}
                  </span>
                )}
                {worktree.counts.untracked > 0 && (
                  <span
                    className="rounded border border-dashed border-line-strong px-1 py-0.5 text-fg-muted"
                    title="未跟踪文件默认不纳入提交"
                  >
                    未跟踪 {worktree.counts.untracked}
                  </span>
                )}
                {clean && (worktree.counts.unpushed ?? 0) === 0 && (worktree.counts.committed ?? 0) === 0 && (
                  <span className="text-fg-faint">干净</span>
                )}
              </>
            )}
          </div>
        </div>

        {/* 第二行：来源 + 分支 + 补充事实计数 + 轻量操作菜单 */}
        <div className="mt-1 flex items-center gap-1.5 text-[11px] text-fg-muted tabular-nums">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            {inaccessible ? (
              <span className="truncate text-fg-muted">{accessReasonLabel(worktree)}</span>
            ) : (
              <>
                <span className="inline-flex shrink-0 items-center gap-0.5 text-fg-faint">
                  {worktree.source === "external" && <ExternalLink size={10} aria-hidden />}
                  {sourceLabel(worktree.source, worktree.taskId)}
                </span>
                {showBranchInSubtitle && (
                  <span className="inline-flex min-w-0 max-w-[140px] items-center gap-0.5 font-code text-[10.5px] text-fg-muted">
                    <GitBranch size={10} className="shrink-0 text-fg-faint" aria-hidden />
                    <span className="truncate">{branchText}</span>
                  </span>
                )}
                {worktree.counts.committed !== null && worktree.counts.committed > 0 && (
                  <span className="text-fg-muted">已提交 {worktree.counts.committed}</span>
                )}
                {(worktree.counts.unpushed ?? 0) > 0 && (
                  <span className="font-medium text-green">领先远端 {worktree.counts.unpushed}</span>
                )}
                {(worktree.counts.behind ?? 0) > 0 && (
                  <span className="text-amber">落后远端 {worktree.counts.behind}</span>
                )}
                {showNoUpstream && <span className="text-amber">未设上游</span>}
                {worktree.stale && (
                  <span className="text-fg-faint">未核实 · {formatRelativeTime(worktree.checkedAt)}</span>
                )}
              </>
            )}
          </div>

          {/* 单行更多操作菜单（避免每行堆叠 4 个按钮） */}
          {!inaccessible && !isolated && (
            <div
              ref={menuRef}
              className={`relative shrink-0 transition-opacity ${
                menuOpen || selected ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
              }`}
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="oc-button oc-button--icon oc-button--compact h-6 w-6"
                aria-label={`工作树 ${primaryTitle} 更多操作`}
                aria-expanded={menuOpen}
                aria-haspopup="menu"
                onClick={() => setMenuOpen((v) => !v)}
              >
                <MoreHorizontal size={13} aria-hidden />
              </button>
              {menuOpen && (
                <div
                  role="menu"
                  className="oc-popover absolute right-0 top-7 z-30 min-w-[164px] p-1 text-xs shadow-lg"
                >
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!connected || !commitRule.allowed}
                    title={commitRule.reason}
                    className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-fg hover:bg-hover disabled:opacity-40"
                    onClick={() => {
                      setMenuOpen(false);
                      onOpenCommit(worktree);
                    }}
                  >
                    <GitCommitHorizontal size={12} aria-hidden />
                    提交…
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!connected || !mergeRule.allowed || !worktree.branch}
                    title={mergeRule.reason}
                    className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-fg hover:bg-hover disabled:opacity-40"
                    onClick={() => {
                      setMenuOpen(false);
                      if (worktree.branch) onOpenMerge(worktree.branch);
                    }}
                  >
                    <GitMerge size={12} aria-hidden />
                    合并…
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!connected || !pushRule.allowed || !worktree.branch}
                    title={pushRule.reason}
                    className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-fg hover:bg-hover disabled:opacity-40"
                    onClick={() => {
                      setMenuOpen(false);
                      if (worktree.branch) onOpenPush(worktree.branch);
                    }}
                  >
                    <Upload size={12} aria-hidden />
                    推送…
                  </button>
                  <div className="my-1 h-px bg-line" />
                  {onOpenInEditor && (
                    <button
                      type="button"
                      role="menuitem"
                      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-fg hover:bg-hover"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenInEditor(worktree.worktreePath);
                      }}
                    >
                      <FolderOpen size={12} aria-hidden />
                      在编辑器中打开
                    </button>
                  )}
                  {worktree.taskId && onOpenTask && (
                    <button
                      type="button"
                      role="menuitem"
                      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-fg hover:bg-hover"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenTask(worktree.taskId!);
                      }}
                    >
                      <MessageSquare size={12} aria-hidden />
                      打开关联任务
                    </button>
                  )}
                  {worktree.branch && (
                    <button
                      type="button"
                      role="menuitem"
                      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-fg hover:bg-hover"
                      onClick={() => {
                        setMenuOpen(false);
                        void navigator.clipboard?.writeText(worktree.branch ?? "");
                      }}
                    >
                      <Copy size={12} aria-hidden />
                      复制分支名
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!connected || !canDiscard}
                    className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-red hover:bg-red-bg disabled:opacity-40"
                    onClick={() => {
                      setMenuOpen(false);
                      onOpenDiscard(worktree);
                    }}
                  >
                    <Trash2 size={12} aria-hidden />
                    丢弃改动…
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* 不可访问工作树的直达恢复入口（诚实展示，不伪装干净） */}
        {inaccessible && (
          <div
            className="mt-1.5 flex items-center gap-1.5"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="oc-button oc-button--subtle oc-button--compact h-6 gap-1 px-2 text-[11px]"
              disabled={!connected}
              onClick={onRetryAccess}
            >
              <RefreshCw size={10} aria-hidden />
              重试定位
            </button>
            <button
              type="button"
              className="oc-button oc-button--subtle oc-button--compact h-6 px-2 text-[11px]"
              disabled={!connected}
              onClick={() => onForgetWorktree(worktree.worktreePath)}
              title="仅移除工作树登记记录，不删除本地分支与目录"
            >
              移除登记
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
