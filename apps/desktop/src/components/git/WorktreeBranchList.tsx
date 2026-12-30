import React, { useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Cloud,
  GitBranch,
  Info,
  Shield
} from "lucide-react";
import type { GitBranchView, GitWorktreeView } from "@myagent/protocol-sdk";
import {
  formatBranchDisplayName,
  isProtectedBranch,
  type WorktreeFilter
} from "./git-collab-model";
import { WorktreeRow } from "./WorktreeRow";

interface WorktreeBranchListProps {
  worktrees: GitWorktreeView[];
  allBranches: GitBranchView[];
  orphanBranches: GitBranchView[];
  remoteBranches?: GitBranchView[];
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
  remoteBranches = [],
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
  const [remoteExpanded, setRemoteExpanded] = useState(false);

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
          className="flex w-full items-center gap-1.5 border-b border-line/70 bg-sidebar/30 px-3 py-1.5 text-left text-[11px] font-medium text-fg-muted hover:text-fg"
          aria-expanded={wtExpanded}
          onClick={() => setWtExpanded((v) => !v)}
        >
          {wtExpanded ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
          <span>工作树</span>
          <span className="tabular-nums text-fg-faint">{worktrees.length}</span>
        </button>

        {wtExpanded && (
          <div role="list" className="divide-y divide-line/60">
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

      {/* 分组 B：仅真正本地分支（无工作树），严格排除 refs/remotes/* */}
      {orphanBranches.length > 0 && (
        <section aria-label="无工作树的本地分支" className="border-t border-line">
          <button
            type="button"
            className="flex w-full items-center gap-1.5 border-b border-line/70 bg-sidebar/30 px-3 py-1.5 text-left text-[11px] font-medium text-fg-muted hover:text-fg"
            aria-expanded={orphanExpanded}
            onClick={() => setOrphanExpanded((v) => !v)}
          >
            {orphanExpanded ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
            <span>本地分支（无工作树）</span>
            <span className="tabular-nums text-fg-faint">{orphanBranches.length}</span>
          </button>

          {orphanExpanded && (
            <div role="list" className="divide-y divide-line/60">
              {orphanBranches.map((branch) => {
                const isSelected = selectedKey === `branch:${branch.name}`;
                const branchProtected = isProtectedBranch(branch.name, protectedBranches);
                const alreadyMerged = Boolean(defaultMergeTarget && branch.mergedInto?.[defaultMergeTarget]);
                return (
                  <button
                    key={branch.name}
                    type="button"
                    role="listitem"
                    aria-current={isSelected ? "true" : undefined}
                    onClick={() => onSelectBranch(branch)}
                    className={`relative flex w-full flex-col gap-0.5 px-3 py-2 text-left transition-colors ${
                      isSelected ? "bg-active/70" : "hover:bg-hover/50"
                    }`}
                  >
                    {isSelected && <span aria-hidden className="absolute inset-y-1 left-0 w-[2px] rounded-r bg-accent" />}
                    <div className="flex items-center gap-1.5">
                      <GitBranch size={11} className="shrink-0 text-fg-muted" aria-hidden />
                      <span className="min-w-0 flex-1 truncate font-code text-[12px] font-medium text-fg">
                        {branch.name}
                      </span>
                      {branchProtected && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-amber-bg px-1 py-0.5 text-[10px] text-amber">
                          <Shield size={9} aria-hidden />
                          受保护
                        </span>
                      )}
                      {(branch.ahead ?? 0) > 0 && (
                        <span className="shrink-0 text-[10.5px] font-medium text-green tabular-nums">
                          领先远端 {branch.ahead}
                        </span>
                      )}
                      {(branch.behind ?? 0) > 0 && (
                        <span className="shrink-0 text-[10.5px] text-amber tabular-nums">
                          落后远端 {branch.behind}
                        </span>
                      )}
                      {alreadyMerged && (
                        <span className="shrink-0 text-[10.5px] text-fg-faint">无新改动</span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 pl-4 text-[10.5px] text-fg-faint tabular-nums">
                      <span>无工作树 · 仅分支引用</span>
                      <span className="font-code">{branch.sha.slice(0, 7)}</span>
                      {branch.upstream === null && !alreadyMerged && (
                        <span className="text-amber">未设上游</span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* 分组 C：远端追踪分支（默认折叠、只读短名，不混入本地分支） */}
      {filter === "all" && remoteBranches.length > 0 && (
        <section aria-label="远端分支" className="border-t border-line">
          <button
            type="button"
            className="flex w-full items-center gap-1.5 border-b border-line/70 bg-sidebar/30 px-3 py-1.5 text-left text-[11px] font-medium text-fg-muted hover:text-fg"
            aria-expanded={remoteExpanded}
            onClick={() => setRemoteExpanded((v) => !v)}
          >
            {remoteExpanded ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
            <Cloud size={11} className="shrink-0 text-fg-faint" aria-hidden />
            <span>远端分支</span>
            <span className="tabular-nums text-fg-faint">{remoteBranches.length}</span>
          </button>

          {remoteExpanded && (
            <div role="list" className="divide-y divide-line/50">
              {remoteBranches.map((branch) => {
                const displayName = formatBranchDisplayName(branch.name);
                return (
                  <div
                    key={branch.name}
                    role="listitem"
                    title={displayName}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-[11.5px] text-fg-muted"
                  >
                    <GitBranch size={11} className="shrink-0 text-fg-faint" aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-code">{displayName}</span>
                    <span className="shrink-0 font-code text-[10.5px] text-fg-faint tabular-nums">
                      {branch.sha.slice(0, 7)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* 跨克隆提示行（AC-22） */}
      {crossCloneHint && (
        <div className="border-t border-line bg-subtle/35 px-3 py-2 text-[11px] leading-5 text-fg-muted">
          <div className="flex items-start gap-1.5">
            <Info size={12} className="mt-0.5 shrink-0 text-fg-faint" aria-hidden />
            <span>{crossCloneHint}</span>
          </div>
        </div>
      )}
    </div>
  );
}
