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
  compactPathSuffix,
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
  const alreadyMerged = Boolean(defaultMergeTarget && branchView?.mergedInto?.[defaultMergeTarget]);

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
  const name = worktree.worktreePath.split(/[\\/]/).filter(Boolean).at(-1) ?? worktree.worktreePath;

  return (
    <div
      role="listitem"
      aria-current={selected ? "true" : undefined}
      className={`group relative flex items-start gap-2.5 px-3 py-2.5 transition-colors ${
        selected ? "bg-hover/80" : "hover:bg-hover/40"
      } ${inaccessible ? "opacity-[0.78]" : ""}`}
    >
      {/* 选中态左侧 2px 指示条（不仅靠背景色区分，满足 A11y §6.3） */}
      {selected && <span aria-hidden className="absolute inset-y-1.5 left-0 w-[2px] rounded-r bg-accent" />}

      {/* 行首批量提交勾选框 */}
      <div className="pt-0.5" title={batchRule.allowed ? "纳入统一提交计划" : batchRule.reason}>
        <ChoiceCheck
          checked={checked && batchRule.allowed}
          disabled={!connected || !batchRule.allowed}
          onChange={(next) => onToggleCheck(worktree.worktreePath, next)}
          aria-label={`选择工作树 ${name} 用于统一提交`}
        />
      </div>

      <div className="min-w-0 flex-1">
        {/* 第一行：身份、分支胶囊、受保护标识、任务/工具来源徽标 */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className="min-w-0 truncate text-left text-[13px] font-medium text-fg hover:underline"
            onClick={() => onSelect(worktree)}
          >
            {name}
          </button>

          <span
            className="inline-flex max-w-full items-center gap-1 rounded bg-subtle px-1.5 py-0.5 font-code text-[11px] text-fg"
            title={worktree.branch ?? "分离 HEAD"}
          >
            <GitBranch size={11} className="shrink-0 text-fg-muted" aria-hidden />
            <span className="truncate">{worktree.branch ?? `HEAD@${worktree.headSha?.slice(0, 7) ?? "detached"}`}</span>
          </span>

          {branchProtected && (
            <span
              className="inline-flex items-center gap-0.5 rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 text-[10.5px] font-medium text-amber"
              title="受保护分支：合并或推送时将触发二次确认"
            >
              <Shield size={10} aria-hidden />
              受保护
            </span>
          )}

          {worktree.source === "orica_task" && worktree.taskId ? (
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-active hover:text-fg"
              onClick={() => onOpenTask?.(worktree.taskId!)}
              title={worktree.taskTitle ? `打开关联任务：${worktree.taskTitle}` : "打开关联任务会话"}
            >
              <MessageSquare size={10} aria-hidden />
              <span className="max-w-[140px] truncate">
                {sourceLabel(worktree.source, worktree.taskId)}
                {worktree.taskTitle ? ` · ${worktree.taskTitle}` : ""}
              </span>
            </button>
          ) : (
            <span
              className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-0.5 text-[11px] text-fg-muted"
              title={worktree.source === "external" ? "外部工具创建的工作树（非 Orica 托管），代提交时将要求二次确认" : undefined}
            >
              {worktree.source === "external" && <ExternalLink size={10} aria-hidden />}
              {sourceLabel(worktree.source, worktree.taskId)}
            </span>
          )}

          {worktree.busy && (
            <span className="inline-flex items-center gap-1 rounded bg-[var(--oc-running-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--oc-running)]">
              <Loader2 size={10} className="motion-safe:animate-spin" aria-hidden />
              执行中
            </span>
          )}
        </div>

        {/* 第二行：精简路径 + 五类事实分列展示（绝不混算） */}
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px]">
          <span className="max-w-full truncate font-code text-fg-faint" title={worktree.worktreePath}>
            {compactPathSuffix(worktree.worktreePath, 3)}
          </span>
        </div>

        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
          {inaccessible ? (
            <>
              <span className="inline-flex items-center gap-1 rounded bg-red-bg/80 px-1.5 py-0.5 font-medium text-red">
                <AlertTriangle size={11} aria-hidden />
                无法访问
              </span>
              <span className="text-fg-muted">{accessReasonLabel(worktree)}</span>
              <span className="text-fg-faint">
                未核实（上次 {formatRelativeTime(worktree.checkedAt)}）· 已提交内容仍可从分支查看
              </span>
            </>
          ) : (
            <>
              {/* 冲突（最高优先级） */}
              {(worktree.counts.conflict > 0 || worktree.mergeInProgress) && (
                <span className="inline-flex items-center gap-1 rounded border border-red/30 bg-red-bg px-1.5 py-0.5 font-medium text-red">
                  <AlertTriangle size={11} aria-hidden />
                  冲突 {worktree.counts.conflict || 1}
                </span>
              )}

              {/* 干净 */}
              {clean && <span className="rounded bg-subtle px-1.5 py-0.5 text-fg-muted">干净</span>}

              {/* 已提交（相对基准分支） */}
              {worktree.counts.committed !== null && worktree.counts.committed > 0 && (
                <span className="rounded bg-subtle px-1.5 py-0.5 text-fg">
                  已提交 {worktree.counts.committed}
                </span>
              )}

              {/* 未提交（仅已跟踪：暂存 + 未暂存，绝不含未跟踪） */}
              {trackedDirty > 0 && (
                <span
                  className="rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 font-medium text-amber"
                  title={`已暂存 ${worktree.counts.staged} · 未暂存 ${worktree.counts.unstaged}（不含未跟踪文件）`}
                >
                  未提交 {trackedDirty}
                  {worktree.counts.staged > 0 ? `（暂存 ${worktree.counts.staged}）` : ""}
                </span>
              )}

              {/* 未跟踪（独立计数，虚线描边区分） */}
              {worktree.counts.untracked > 0 && (
                <span
                  className="rounded border border-dashed border-line-strong bg-subtle px-1.5 py-0.5 text-fg-muted"
                  title="未跟踪文件默认不纳入提交，需在确认卡中显式勾选"
                >
                  未跟踪 {worktree.counts.untracked}
                </span>
              )}

              {/* 未推送 / 领先 / 落后 / 未设上游（无上游绝不显示为 0） */}
              {worktree.upstream === null ? (
                <span className="rounded bg-amber-bg px-1.5 py-0.5 text-amber">未设上游</span>
              ) : (
                <>
                  {(worktree.counts.unpushed ?? 0) > 0 && (
                    <span className="rounded bg-green-bg px-1.5 py-0.5 font-medium text-green">
                      领先远端 {worktree.counts.unpushed}
                    </span>
                  )}
                  {(worktree.counts.behind ?? 0) > 0 && (
                    <span className="rounded bg-amber-bg px-1.5 py-0.5 text-amber">
                      落后远端 {worktree.counts.behind}
                    </span>
                  )}
                </>
              )}

              {/* 已合并态 */}
              {alreadyMerged && (
                <span className="rounded bg-subtle px-1.5 py-0.5 text-fg-faint">无新改动</span>
              )}

              {worktree.stale && (
                <span className="text-fg-faint">未核实（上次 {formatRelativeTime(worktree.checkedAt)}）</span>
              )}
            </>
          )}
        </div>

        {/* 第三行：动作条（窄屏自动折行，不依赖 hover） */}
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {inaccessible ? (
            <>
              <button
                type="button"
                className="oc-button oc-button--compact min-h-[28px] gap-1 px-2 text-[11.5px]"
                disabled={!connected}
                onClick={onRetryAccess}
              >
                <RefreshCw size={11} aria-hidden />
                重试定位
              </button>
              <button
                type="button"
                className="oc-button oc-button--compact min-h-[28px] gap-1 px-2 text-[11.5px]"
                disabled={!connected}
                onClick={() => onForgetWorktree(worktree.worktreePath)}
                title="仅移除工作树登记记录，不删除本地分支与目录"
              >
                移除登记
              </button>
              {worktree.branch && (
                <button
                  type="button"
                  className="oc-button oc-button--compact min-h-[28px] px-2 text-[11.5px]"
                  onClick={() => onSelect(worktree)}
                >
                  查看分支提交
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                className="oc-button oc-button--compact min-h-[28px] px-2 text-[11.5px]"
                onClick={() => onSelect(worktree)}
              >
                查看差异
              </button>
              {!isolated && (
                <>
                  <button
                    type="button"
                    className="oc-button oc-button--compact min-h-[28px] gap-1 px-2 text-[11.5px]"
                    disabled={!connected || !commitRule.allowed}
                    title={commitRule.reason ?? "打开该工作树的提交确认卡（不推送）"}
                    onClick={() => onOpenCommit(worktree)}
                  >
                    <GitCommitHorizontal size={12} aria-hidden />
                    提交…
                  </button>
                  <button
                    type="button"
                    className="oc-button oc-button--compact min-h-[28px] gap-1 px-2 text-[11.5px]"
                    disabled={!connected || !mergeRule.allowed || !worktree.branch}
                    title={mergeRule.reason ?? "打开本地集成合并计划（不推送）"}
                    onClick={() => worktree.branch && onOpenMerge(worktree.branch)}
                  >
                    <GitMerge size={12} aria-hidden />
                    合并…
                  </button>
                  <button
                    type="button"
                    className="oc-button oc-button--compact min-h-[28px] gap-1 px-2 text-[11.5px]"
                    disabled={!connected || !pushRule.allowed || !worktree.branch}
                    title={pushRule.reason ?? "打开独立远程推送确认卡（禁用 --force）"}
                    onClick={() => worktree.branch && onOpenPush(worktree.branch)}
                  >
                    <Upload size={12} aria-hidden />
                    推送…
                  </button>

                  {/* 更多菜单 */}
                  <div ref={menuRef} className="relative">
                    <button
                      type="button"
                      className="oc-button oc-button--icon oc-button--compact h-7 w-7"
                      aria-label={`工作树 ${name} 更多操作`}
                      aria-expanded={menuOpen}
                      aria-haspopup="menu"
                      onClick={() => setMenuOpen((v) => !v)}
                    >
                      <MoreHorizontal size={13} aria-hidden />
                    </button>
                    {menuOpen && (
                      <div
                        role="menu"
                        className="oc-popover absolute right-0 top-8 z-20 min-w-[164px] p-1 text-xs shadow-lg"
                      >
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
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
