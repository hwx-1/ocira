import React, { useMemo, useState } from "react";
import { ChevronRight, Cloud, GitBranch, Search, ShieldCheck, X } from "lucide-react";
import type { GitBranchView, GitWorktreeView } from "@myagent/protocol-sdk";
import { formatBranchDisplayName, isRemoteBranch, type WorktreeFilter } from "./git-collab-model";
import { WorktreeRow } from "./WorktreeRow";

export type RepositoryTab = "worktrees" | "branches";
export function branchStatus(branch: GitBranchView, target: string | null) {
  if (isRemoteBranch(branch)) return "远端分支";
  if (target && branch.mergedInto?.[target]) return "已合入 " + target;
  if (branch.ahead && branch.behind) return "领先 " + branch.ahead + " · 落后 " + branch.behind;
  if (branch.ahead) return "待推送 " + branch.ahead;
  if (branch.behind) return "落后 " + branch.behind;
  if (!branch.upstream) return "未设上游";
  return branch.ahead === 0 && branch.behind === 0 ? "已同步" : "待核实";
}

interface Props {
  tab: RepositoryTab;
  setTab: (next: RepositoryTab) => void;
  totalTrees: number;
  totalBranches: number;
  worktrees: GitWorktreeView[];
  branches: GitBranchView[];
  defaultMergeTarget: string | null;
  protectedBranches: readonly string[];
  readOnly: boolean;
  filter: WorktreeFilter;
  onClearFilter: () => void;
  checkedWorktrees: Set<string>;
  onToggleCheck: (path: string, checked: boolean) => void;
  onSelectWorktree: (wt: GitWorktreeView) => void;
  onSelectBranch: (branch: GitBranchView) => void;
  onRetryAccess: () => void;
  crossCloneHint?: string;
}

export function WorktreeBranchList(p: Props) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const worktrees = p.worktrees.filter(wt => !q || [wt.branch, wt.worktreePath, wt.taskTitle].some(s => s?.toLowerCase().includes(q)));
  const branches = useMemo(() => p.branches.filter(branch => !q || formatBranchDisplayName(branch.name).toLowerCase().includes(q)), [p.branches, q]);
  const trees = p.tab === "worktrees";
  const showSearch = !trees || p.totalTrees > 6;
  const empty = trees ? !worktrees.length : !branches.length;
  const switchTab = (next: RepositoryTab) => { setQuery(""); p.setTab(next); };
  return <>
    <div className="go-tabs" role="tablist" aria-label="仓库视图">
      {(["worktrees", "branches"] as const).map(id =>
        <button type="button" role="tab" key={id} aria-selected={p.tab === id} onClick={() => switchTab(id)}
          onKeyDown={e => {
            if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
            e.preventDefault();
            switchTab(trees ? "branches" : "worktrees");
            (e.currentTarget.parentElement?.querySelectorAll("button")[trees ? 1 : 0] as HTMLButtonElement)?.focus();
          }}>
          {id === "worktrees" ? "工作树" : "分支"}<span>{id === "worktrees" ? p.totalTrees : p.totalBranches}</span>
        </button>)}
    </div>
    {showSearch && <label className="go-search">
      <Search size={15} /><input value={query} placeholder={trees ? "搜索工作树或任务" : "搜索本地或远端分支"}
        onChange={event => setQuery(event.target.value)} />
      {query && <button title="清除搜索" onClick={() => setQuery("")}><X size={14} /></button>}
    </label>}
    {p.crossCloneHint && <p className="go-message">{p.crossCloneHint}</p>}
    <div role="tabpanel" aria-label={trees ? "工作树" : "分支"}>
      {empty && <div className="go-empty">
        {q ? "没有匹配的结果" : p.filter === "all" ? trees ? "没有工作树" : "没有分支" : "没有符合筛选条件的结果"}
        {(p.filter !== "all" || q) && <button className="oc-button" onClick={() => { setQuery(""); p.onClearFilter(); }}>显示全部</button>}
      </div>}
      {trees ? worktrees.map(wt => <WorktreeRow key={wt.worktreePath} wt={wt} protectedBranches={p.protectedBranches}
        readOnly={p.readOnly} checked={p.checkedWorktrees.has(wt.worktreePath)}
        check={value => p.onToggleCheck(wt.worktreePath, value)} onSelect={() => p.onSelectWorktree(wt)} onRetry={p.onRetryAccess} />)
        : branches.map(branch => <div className="go-row" key={branch.name}>
          <button type="button" className="go-target" onClick={() => p.onSelectBranch(branch)}>
            <span className="go-tile">{isRemoteBranch(branch) ? <Cloud size={18} /> : <GitBranch size={18} />}</span>
            <span className="go-name">
              <b><span title={formatBranchDisplayName(branch.name)}>{formatBranchDisplayName(branch.name)}</span>
                {branch.protected && <ShieldCheck aria-label="受保护" size={14} />}</b>
              <code>{branch.sha.slice(0, 7)}{branch.worktrees.length ? " · 已关联工作树" :
                isRemoteBranch(branch) ? "" : " · 无工作树"}</code>
            </span>
            <span data-tone="quiet">{branchStatus(branch, p.defaultMergeTarget)}</span><ChevronRight size={15} />
          </button>
        </div>)}
    </div>
  </>;
}
