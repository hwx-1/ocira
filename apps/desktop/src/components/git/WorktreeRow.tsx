import React from "react";
import { AlertCircle, ChevronRight, FolderGit2, GitBranch, ShieldCheck } from "lucide-react";
import type { GitWorktreeView } from "@myagent/protocol-sdk";
import { accessReasonLabel, canSelectForBatchCommit, isProtectedBranch, sourceLabel, worktreeTrackedDirtyCount } from "./git-collab-model";

export function worktreeSummary(wt: GitWorktreeView): [string, string] {
  const n = wt.counts;
  if (wt.access !== "ok") return ["无法访问", "error"];
  if (wt.stale) return ["待核实", "warn"];
  if (n.conflict || wt.mergeInProgress) return [n.conflict ? n.conflict + " 个冲突" : "合并中", "error"];
  if (wt.busy) return ["任务执行中", "quiet"];
  const pending = worktreeTrackedDirtyCount(wt);
  if (pending) return ["未提交 " + pending + (n.untracked ? " · 未跟踪 " + n.untracked : ""), "active"];
  if (n.untracked) return ["未跟踪 " + n.untracked, "active"];
  if (n.unpushed && n.behind) return ["领先 " + n.unpushed + " · 落后 " + n.behind, "warn"];
  if (n.unpushed) return ["待推送 " + n.unpushed, "active"];
  if (n.behind) return ["落后远端 " + n.behind, "warn"];
  if (wt.detached) return ["分离 HEAD", "quiet"];
  if (!wt.upstream && n.committed === 0) return ["无新改动", "quiet"];
  if (!wt.upstream) return [n.committed ? "已提交 " + n.committed + " · 未设上游" : "未设上游", "quiet"];
  if (n.unpushed == null || n.behind == null) return ["待核实", "quiet"];
  return ["已同步", "ok"];
}

export function WorktreeRow({ wt, onSelect, checked, check, protectedBranches, readOnly, onRetry }: {
  wt: GitWorktreeView; onSelect: () => void; checked: boolean; check: (value: boolean) => void;
  protectedBranches: readonly string[]; readOnly: boolean; onRetry: () => void;
}) {
  const [label, tone] = worktreeSummary(wt);
  const title = wt.taskTitle || (wt.source === "primary" ? "主工作树" :
    wt.taskId ? sourceLabel(wt.source, wt.taskId) : wt.worktreePath.split(/[\\/]/).pop() || sourceLabel(wt.source));
  const description = [sourceLabel(wt.source, wt.taskId), wt.worktreePath,
    wt.access !== "ok" ? accessReasonLabel(wt) : "",
    wt.access === "ok" && wt.counts.committed ? "已提交 " + wt.counts.committed : "",
    wt.access === "ok" && !wt.upstream && !wt.detached && wt.counts.committed ? "未设上游" : "",
    wt.counts.unpushed ? "领先远端 " + wt.counts.unpushed : "",
    wt.counts.behind ? "落后远端 " + wt.counts.behind : ""].filter(Boolean).join("\n");
  const canCheck = !readOnly && canSelectForBatchCommit(wt, false).allowed;
  const Icon = wt.access !== "ok" ? AlertCircle : wt.source === "primary" ? FolderGit2 : GitBranch;
  return <div className="go-row" data-selected={checked}>
    {canCheck && <input type="checkbox" checked={checked} aria-label={"选择工作树 " + title}
      onChange={event => check(event.target.checked)} />}
    <button type="button" className="go-target" onClick={onSelect} title={description}>
      <span className="go-tile"><Icon size={19} /></span>
      <span className="go-name">
        <b><span>{title}</span>{isProtectedBranch(wt.branch, protectedBranches) && <ShieldCheck size={14} aria-label="受保护" />}</b>
        <code>{wt.branch || (wt.headSha ? "HEAD · " + wt.headSha.slice(0, 7) : "HEAD")}</code>
      </span>
      <span data-tone={tone}>{label}</span>
      {wt.access === "ok" && <ChevronRight size={15} />}
    </button>
    {wt.access !== "ok" && <button className="oc-button oc-button--compact" onClick={onRetry}>重试定位</button>}
  </div>;
}
