import React from "react";
import { DropdownMenu as Menu } from "radix-ui";
import { Copy, Ellipsis, GitCommitHorizontal, GitMerge, GitPullRequest, MessageSquare, ShieldCheck, Upload } from "lucide-react";
import type { GitBranchView, GitWorktreeView } from "@myagent/protocol-sdk";
import { canCommitWorktree, canMergeBranch, canPushBranchLike, formatBranchDisplayName,
  isRemoteBranch, sourceLabel } from "./git-collab-model";

interface Props {
  worktree: GitWorktreeView | null;
  branch?: GitBranchView | null;
  readOnly: boolean;
  target: string | null;
  openTask?: (id: string) => void;
  commit: (wt: GitWorktreeView) => void;
  merge: (source: string) => void;
  push: (branch: string) => void;
  notify: (text: string) => void;
  pullRequest: () => void;
}

export function GitDetailActions({ worktree: wt, branch, readOnly, target, openTask, commit, merge, push, notify, pullRequest }: Props) {
  const name = wt?.branch ?? branch?.name;
  const remote = branch && isRemoteBranch(branch);
  const readonly = readOnly || !!remote || !!wt?.isolated || !!wt?.stale || !!wt?.busy || (!!wt && wt.access !== "ok");
  const canCommit = !!wt && canCommitWorktree(wt, readonly).allowed;
  const conflict = !!wt?.mergeInProgress || !!wt?.counts.conflict;
  const canMerge = target && canMergeBranch(branch, target, { repoIsolated: readonly, hasConflict: conflict }).allowed;
  const canPush = canPushBranchLike(name ?? null, wt ? wt.counts.unpushed : branch?.ahead ?? null,
    wt ? wt.upstream : branch?.upstream ?? null, wt ? wt.counts.committed : branch?.mergedInto?.[target || ""] ? 0 : null,
    { repoIsolated: readonly, accessOk: !wt || wt.access === "ok", hasConflict: conflict }).allowed;
  const copy = (text: string) => void navigator.clipboard.writeText(text).then(() => notify("已复制")).catch(() => notify("无法访问剪贴板"));
  return <div className="go-detail">
    <div className="go-name">
      <b><span>{wt?.taskTitle || (name ? formatBranchDisplayName(name) : "分离 HEAD")}</span>
        {branch?.protected && <ShieldCheck aria-label="受保护" size={14} />}</b>
      <code title={wt?.worktreePath}>{wt ? (wt.taskTitle ? wt.branch + " · " : "") + sourceLabel(wt.source, wt.taskId) :
        remote ? "远端分支 · 只读" : "无工作树 · 只读比较"} · {(wt?.headSha || branch?.sha)?.slice(0, 7) ?? "未提交"}</code>
    </div>
    {canCommit && <button className="oc-button oc-button--primary gap-1.5" onClick={() => commit(wt)}>
      <GitCommitHorizontal size={15} />提交改动…
    </button>}
    <Menu.Root modal={false}>
      <Menu.Trigger className="go-icon" aria-label="分支操作"><Ellipsis size={17} /></Menu.Trigger>
      <Menu.Portal><Menu.Content className="oc-popover go-menu" align="end" collisionPadding={10} sideOffset={6}>
        {name && canMerge && <Menu.Item onSelect={() => merge(name)}><GitMerge size={15} />合并到 {target}…</Menu.Item>}
        {name && canPush && <Menu.Item onSelect={() => push(name)}><Upload size={15} />远程推送…</Menu.Item>}
        {wt?.branch && !readonly && !conflict && wt.headSha && <Menu.Item onSelect={pullRequest}>
          <GitPullRequest size={15} />拉取请求…
        </Menu.Item>}
        {wt?.taskId && openTask && <Menu.Item onSelect={() => openTask(wt.taskId!)}><MessageSquare size={15} />打开关联任务</Menu.Item>}
        {wt && <Menu.Item onSelect={() => copy(wt.worktreePath)}><Copy size={15} />复制工作树路径</Menu.Item>}
        {name && <Menu.Item onSelect={() => copy(formatBranchDisplayName(name))}><Copy size={15} />复制分支名</Menu.Item>}
        {branch?.sha && <Menu.Item onSelect={() => copy(branch.sha)}><Copy size={15} />复制提交编号</Menu.Item>}
      </Menu.Content></Menu.Portal>
    </Menu.Root>
  </div>;
}
