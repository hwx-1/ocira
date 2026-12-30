import React, { useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitMerge,
  Info,
  Shield,
  Upload
} from "lucide-react";
import type { GitBranchView, GitWorktreeView } from "@myagent/protocol-sdk";
import {
  canMergeBranch,
  canPushBranchLike,
  isProtectedBranch,
  type WorktreeFilter
} from "./git-collab-model";
import { WorktreeRow } from "./WorktreeRow";

interface WorktreeBranchListProps {
  worktrees: GitWorktreeView[];
  allBranches: GitBranchView[];
  orphanBranches: GitBranchView[];
  defaultMergeTarget: string | null;
  protectedBranches: readonly string[];
  repoIsolated: boolean;
  connected: boolean;
  filter: WorktreeFilter;
  onClearFilter: () => void;
  selectedKey: string | null;
  checkedWorktrees: Set<string>;
  onToggleCheck: (worktreePath: string, checked: boolean) => void;
  onSelectWorktree: (worktree: GitWorktreeView) => void;
  onSelectBranch: (branch: GitBranchView) => void;
  onOpenCommit: (worktree: GitWorktreeView) => void;
  onOpenMerge: (branch: string) => void;
  onOpenPush: (branch: string) => void;
  onOpenDiscard: (worktree: GitWorktreeView) => void;
  onRetryAccess: () => void;
  onForgetWorktree: (worktreePath: string) => void;
  onOpenTask?: (taskId: string) => void;
  onOpenInEditor?: (worktreePath: string) => void;
  crossCloneHint?: string;
}

export function WorktreeBranchList({
  worktrees,
  allBranches,
  orphanBranches,
  defaultMergeTarget,
  protectedBranches,
  repoIsolated,
  connected,
  filter,
  onClearFilter,
  selectedKey,
  checkedWorktrees,
  onToggleCheck,
  onSelectWorktree,
  onSelectBranch,
  onOpenCommit,
  onOpenMerge,
  onOpenPush,
  onOpenDiscard,
  onRetryAccess,
  onForgetWorktree,
  onOpenTask,
  onOpenInEditor,
  crossCloneHint
}: WorktreeBranchListProps) {
  const [wtExpanded, setWtExpanded] = useState(true);
  const [orphanExpanded, setOrphanExpanded] = useState(true);

  const branchByName = new Map(allBranches.map((b) => [b.name, b]));
  const totalVisible = worktrees.length + orphanBranches.length;

  if (totalVisible === 0 && filter !== "all") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-10 text-center text-xs text-fg-muted">
        <p>当前筛选条件下没有工作树或分支。</p>
        <button type="button" className="oc-button oc-button--compact px-3 text-xs" onClick={onClearFilter}>
          清除筛选
        </button>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto">
      {/* 分组 A：工作树（主工作树置顶 + 链接工作树） */}
      <section aria-label="工作树列表">
        <button
          type="button"
          className="flex w-full items-center gap-1.5 border-b border-line bg-sidebar/35 px-3 py-1.5 text-left text-[11.5px] font-medium text-fg-muted hover:text-fg"
          aria-expanded={wtExpanded}
          onClick={() => setWtExpanded((v) => !v)}
        >
          {wtExpanded ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
          <span>工作树</span>
          <span className="tabular-nums text-fg-faint">{worktrees.length}</span>
        </button>

        {wtExpanded && (
          <div role="list" className="divide-y divide-line">
            {worktrees.map((wt) => (
              <WorktreeRow
                key={wt.worktreePath}
                worktree={wt}
                branchView={wt.branch ? branchByName.get(wt.branch) : undefined}
                defaultMergeTarget={defaultMergeTarget}
                protectedBranches={protectedBranches}
                repoIsolated={repoIsolated}
                connected={connected}
                selected={selectedKey === `wt:${wt.worktreePath}`}
                checked={checkedWorktrees.has(wt.worktreePath)}
                onToggleCheck={onToggleCheck}
                onSelect={onSelectWorktree}
                onOpenCommit={onOpenCommit}
                onOpenMerge={onOpenMerge}
                onOpenPush={onOpenPush}
                onOpenDiscard={onOpenDiscard}
                onRetryAccess={onRetryAccess}
                onForgetWorktree={onForgetWorktree}
                onOpenTask={onOpenTask}
                onOpenInEditor={onOpenInEditor}
              />
            ))}
          </div>
        )}
      </section>

      {/* 分组 B：本地分支（无工作树，PRD Q2） */}
      {orphanBranches.length > 0 && (
        <section aria-label="无工作树的本地分支" className="border-t border-line">
          <button
            type="button"
            className="flex w-full items-center gap-1.5 border-b border-line bg-sidebar/35 px-3 py-1.5 text-left text-[11.5px] font-medium text-fg-muted hover:text-fg"
            aria-expanded={orphanExpanded}
            onClick={() => setOrphanExpanded((v) => !v)}
          >
            {orphanExpanded ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
            <span>本地分支（无工作树）</span>
            <span className="tabular-nums text-fg-faint">{orphanBranches.length}</span>
          </button>

          {orphanExpanded && (
            <div role="list" className="divide-y divide-line">
              {orphanBranches.map((branch) => {
                const isSelected = selectedKey === `branch:${branch.name}`;
                const branchProtected = isProtectedBranch(branch.name, protectedBranches);
                const alreadyMerged = Boolean(defaultMergeTarget && branch.mergedInto?.[defaultMergeTarget]);
                const mergeRule = canMergeBranch(branch, defaultMergeTarget, { repoIsolated });
                const pushRule = canPushBranchLike(branch.name, branch.ahead, branch.upstream, null, {
                  repoIsolated,
                  accessOk: true
                });
                return (
                  <div
                    key={branch.name}
                    role="listitem"
                    aria-current={isSelected ? "true" : undefined}
                    className={`relative px-3 py-2.5 transition-colors ${
                      isSelected ? "bg-hover/80" : "hover:bg-hover/40"
                    }`}
                  >
                    {isSelected && <span aria-hidden className="absolute inset-y-1.5 left-0 w-[2px] rounded-r bg-accent" />}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        className="inline-flex min-w-0 items-center gap-1 font-code text-xs font-medium text-fg hover:underline"
                        onClick={() => onSelectBranch(branch)}
                      >
                        <GitBranch size={12} className="shrink-0 text-fg-muted" aria-hidden />
                        <span className="truncate">{branch.name}</span>
                      </button>
                      <span className="font-code text-[11px] text-fg-faint">{branch.sha.slice(0, 7)}</span>
                      <span className="rounded bg-subtle px-1.5 py-0.5 text-[10.5px] text-fg-muted">
                        无工作树 · 仅分支引用
                      </span>
                      {branchProtected && (
                        <span className="inline-flex items-center gap-0.5 rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 text-[10.5px] text-amber">
                          <Shield size={10} aria-hidden />
                          受保护
                        </span>
                      )}
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
                      {branch.upstream === null ? (
                        <span className="rounded bg-amber-bg px-1.5 py-0.5 text-amber">未设上游</span>
                      ) : (
                        <>
                          {(branch.ahead ?? 0) > 0 && (
                            <span className="rounded bg-green-bg px-1.5 py-0.5 font-medium text-green">
                              领先远端 {branch.ahead}
                            </span>
                          )}
                          {(branch.behind ?? 0) > 0 && (
                            <span className="rounded bg-amber-bg px-1.5 py-0.5 text-amber">
                              落后远端 {branch.behind}
                            </span>
                          )}
                        </>
                      )}
                      {alreadyMerged && (
                        <span className="rounded bg-subtle px-1.5 py-0.5 text-fg-faint">无新改动</span>
                      )}
                    </div>

                    {/* 无工作树分支仅允许查看提交差异、合并、推送；不展示提交/丢弃（Q2） */}
                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        className="oc-button oc-button--compact min-h-[28px] px-2 text-[11.5px]"
                        onClick={() => onSelectBranch(branch)}
                      >
                        查看提交差异
                      </button>
                      {!repoIsolated && (
                        <>
                          <button
                            type="button"
                            className="oc-button oc-button--compact min-h-[28px] gap-1 px-2 text-[11.5px]"
                            disabled={!connected || !mergeRule.allowed}
                            title={mergeRule.reason ?? "生成本地合并计划（不推送）"}
                            onClick={() => onOpenMerge(branch.name)}
                          >
                            <GitMerge size={12} aria-hidden />
                            合并…
                          </button>
                          <button
                            type="button"
                            className="oc-button oc-button--compact min-h-[28px] gap-1 px-2 text-[11.5px]"
                            disabled={!connected || !pushRule.allowed}
                            title={pushRule.reason ?? "生成独立远程推送计划（禁用 --force）"}
                            onClick={() => onOpenPush(branch.name)}
                          >
                            <Upload size={12} aria-hidden />
                            推送…
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* 跨克隆提示行（AC-22） */}
      {crossCloneHint && (
        <div className="border-t border-line bg-subtle/40 px-3 py-2 text-[11.5px] leading-5 text-fg-muted">
          <div className="flex items-start gap-1.5">
            <Info size={13} className="mt-0.5 shrink-0 text-fg-faint" aria-hidden />
            <span>{crossCloneHint}</span>
          </div>
        </div>
      )}
    </div>
  );
}
