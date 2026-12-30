import React from "react";
import { Cloud, GitBranch, GitCommitHorizontal, GitMerge, ShieldAlert } from "lucide-react";
import type { GitBranchView, GitMergePlan, GitPushPlan } from "@myagent/protocol-sdk";
import { ChoiceCheck, ChoiceField } from "../Controls";

interface Props {
  plan: GitMergePlan | GitPushPlan;
  branches: GitBranchView[];
  merge?: (source: string, target: string, temporary: boolean) => void;
  push?: (branch: string, remote: string, setUpstream: boolean) => void;
}

export function BranchPlanPreview({ plan, branches, merge, push }: Props) {
  const m = "sourceBranch" in plan ? plan : null;
  const p = "localBranch" in plan ? plan : null;
  const source = m?.sourceBranch ?? p!.localBranch;
  const target = m?.targetBranch ?? p!.remote + "/" + p!.remoteBranch;
  const options = branches.map(b => [b.name, b.name, b.name === m?.targetBranch] as const);
  const destination = branches.map(b => [b.name, b.name, b.name === source] as const);
  const temporary = m?.strategy === "temp-integration-branch";

  return <>
    <div className="go-refs">
      <div><GitBranch size={17} /><span>{m ? "源分支" : "本地分支"}</span>
        {options.length > 1 && (m ? merge : push) ? <ChoiceField aria-label={m ? "选择源分支" : "选择待推送分支"}
          value={source} options={options} onChange={branch => {
            if (m) merge?.(branch, target, temporary);
            if (p) push?.(branch, p.remote, p.setUpstream);
          }}/> : <code>{source}</code>}
      </div>
      <div>{m ? <GitMerge size={17}/> : <Cloud size={17}/>}<span>{m ? "目标分支" : "远程分支"}</span>
        {m && merge && destination.length > 1 ? <ChoiceField aria-label="选择目标分支" value={target} options={destination}
          onChange={branch => merge(source, branch, false)}/> : <code>{target}</code>}
      </div>
    </div>
    {p && push && <label className="go-ref-option">
      <ChoiceCheck checked={p.setUpstream} onChange={value => push(source, p.remote, value)} aria-label="设置上游跟踪" />
      推送后将这个远程分支设为上游
    </label>}
    {m && merge && (temporary || m.blockReason?.code === "NO_TARGET_WORKTREE") &&
      <label className="go-ref-option">
        <ChoiceCheck checked={temporary} onChange={value => merge(source, target, value)} aria-label="使用临时集成分支" />
        目标分支未检出，使用临时集成分支进行本地合并
      </label>}
    {!!plan.commits.length && <div className="go-outgoing">
      <header><GitCommitHorizontal size={18} />{plan.commits.length} 个提交{m && <span>{m.changedFiles} 个文件</span>}</header>
      <ul>
        {plan.commits.map(commit => <li key={commit.sha}><span>{commit.subject || "无提交说明"}</span><code>{commit.sha.slice(0, 7)}</code></li>)}
      </ul>
    </div>}
    {(plan.targetProtected || p?.createsRemoteBranch) && <div className="go-branch-warning"><ShieldAlert size={16}/>
      <span>{plan.targetProtected && "受保护分支 · 需二次确认"}{plan.targetProtected && p?.createsRemoteBranch && "。"}
        {p?.createsRemoteBranch && "将新建远端分支"}</span>
    </div>}
    {p && <p className="go-plan-tip">不会强制推送、合并或创建拉取请求。</p>}
  </>;
}
