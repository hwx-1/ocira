import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  ShieldAlert,
  Trash2,
  Upload
} from "lucide-react";
import type {
  GitAction,
  GitOperationPlan,
  GitOperationTargetPlan,
  GitPlanExclusion
} from "@myagent/protocol-sdk";
import { ChoiceCheck } from "../Controls";
import {
  actionTitle,
  compactPathSuffix,
  formatExactTime,
  isCommitTarget,
  isMergeTarget,
  isPushTarget,
  sourceLabel
} from "../git/git-collab-model";

export interface GitApprovalPayload {
  planId?: string;
  planFingerprint?: string;
  action?: GitAction;
  repoId?: string;
  repoName?: string;
  repoPath?: string;
  botName?: string;
  identity?: string;
  conversation?: string;
  message?: string;
  effects?: GitOperationPlan["effects"];
  excludes?: GitPlanExclusion[];
  details?: GitOperationTargetPlan[];
  plan?: GitOperationPlan;
  targets?: Array<{
    targetKey?: string;
    paths?: string[];
    worktreePath?: string;
    branch?: string;
    sourceBranch?: string;
    targetBranch?: string;
    remote?: string;
    remoteBranch?: string;
    source?: string;
    filesCount?: number;
    untrackedCount?: number;
    requiresSecondConfirm?: boolean;
    targetProtected?: boolean;
  }>;
  excludesSummary?: string;
  expiresAt?: number;
  stale?: boolean;
  clarification?: {
    reason: "multiple_repos" | "ambiguous_scope" | "target_missing" | "target_inaccessible";
    candidates: Array<{ repoId: string; label: string; subtitle?: string }>;
  };
}

interface GitDecisionCardBodyProps {
  actionType: string;
  payload: GitApprovalPayload;
  en?: boolean;
  onSelectRepoCandidate?: (repoId: string) => void;
  onConfirmScope?: (selectedTargetKeys: string[], includeUntracked: boolean) => void;
}

function ActionBadge({ action }: { action?: GitAction }) {
  switch (action) {
    case "commit":
      return (
        <span className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-0.5 text-[11px] font-medium text-fg">
          <GitCommitHorizontal size={11} aria-hidden />
          仅本地提交（不合并、不推送）
        </span>
      );
    case "merge":
      return (
        <span className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-0.5 text-[11px] font-medium text-fg">
          <GitMerge size={11} aria-hidden />
          仅本地合并（不推送）
        </span>
      );
    case "push":
      return (
        <span className="inline-flex items-center gap-1 rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 text-[11px] font-medium text-amber">
          <Upload size={11} aria-hidden />
          远程推送（禁用 --force）
        </span>
      );
    case "discard":
      return (
        <span className="inline-flex items-center gap-1 rounded border border-red/35 bg-red-bg px-1.5 py-0.5 text-[11px] font-medium text-red">
          <Trash2 size={11} aria-hidden />
          永久丢弃改动（当前未开放）
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-0.5 text-[11px] font-medium text-fg">
          <GitBranch size={11} aria-hidden />
          Git 协同操作
        </span>
      );
  }
}

export function isGitDecisionAction(actionType: string): boolean {
  return (
    actionType === "git.commit" ||
    actionType === "git.merge" ||
    actionType === "git.push" ||
    actionType === "git.discard" ||
    actionType === "git.commitPlan" ||
    actionType === "git.mergePlan" ||
    actionType === "git.pushPlan" ||
    actionType === "git.discardPlan" ||
    actionType === "git.clarify"
  );
}

function inferAction(actionType: string, payload: GitApprovalPayload): GitAction {
  if (payload.action) return payload.action;
  if (payload.plan?.action) return payload.plan.action;
  if (actionType.includes("merge")) return "merge";
  if (actionType.includes("push")) return "push";
  if (actionType.includes("discard")) return "discard";
  return "commit";
}

/**
 * 挂载在 DecisionCard 内的 Git 自然语言歧义澄清、计划确认与群内 Bot 人工审批内容体。
 * 兼容真实后端 GitCollabRpc 载荷（details / targets.paths / effects / excludes / message / identity）
 * 及结构化 plan 载荷；非模态、不抢占 Composer 焦点（UX §4.4 / §4.5）。
 */
export function GitDecisionCardBody({
  actionType,
  payload,
  onSelectRepoCandidate,
  onConfirmScope
}: GitDecisionCardBodyProps) {
  const action = inferAction(actionType, payload);
  const plan = payload.plan;
  const expiresAt = payload.expiresAt ?? plan?.expiresAt;
  const [expiredNow, setExpiredNow] = useState(() => Boolean(expiresAt && Date.now() >= expiresAt));

  useEffect(() => {
    if (!expiresAt) {
      setExpiredNow(false);
      return;
    }
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      setExpiredNow(true);
      return;
    }
    setExpiredNow(false);
    const timer = setTimeout(() => setExpiredNow(true), remaining);
    return () => clearTimeout(timer);
  }, [expiresAt]);

  const expired = expiredNow || Boolean(expiresAt && Date.now() >= expiresAt);
  const stale = Boolean(payload.stale);
  const unsupportedDiscard = action === "discard";

  // 多项目歧义（默认绝不预选任何项目，AC-09）
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null);
  // 范围歧义澄清：未跟踪文件默认关闭（AC-08）
  const [includeUntracked, setIncludeUntracked] = useState(false);
  const [pickedTargets, setPickedTargets] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const t of payload.targets ?? []) {
      if (t.targetKey) initial.add(t.targetKey);
    }
    return initial;
  });

  if (payload.clarification?.reason === "multiple_repos") {
    return (
      <div className="space-y-2 text-xs leading-5">
        <div className="font-medium text-fg">请选择要操作的共享仓库（默认不预选，不跨项目合并处理）：</div>
        <div role="radiogroup" aria-label="候选仓库" className="space-y-1">
          {payload.clarification.candidates.map((cand) => {
            const chosen = selectedRepo === cand.repoId;
            return (
              <label
                key={cand.repoId}
                className={`flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 ${
                  chosen ? "border-accent bg-hover" : "border-line bg-subtle/35 hover:bg-hover/50"
                }`}
              >
                <input
                  type="radio"
                  name="git-clarify-repo"
                  checked={chosen}
                  onChange={() => {
                    setSelectedRepo(cand.repoId);
                    onSelectRepoCandidate?.(cand.repoId);
                  }}
                />
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-fg">{cand.label}</div>
                  {cand.subtitle && <div className="truncate font-code text-[11px] text-fg-faint">{cand.subtitle}</div>}
                </div>
              </label>
            );
          })}
        </div>
      </div>
    );
  }

  if (payload.clarification?.reason === "target_missing" || payload.clarification?.reason === "target_inaccessible") {
    return (
      <div role="alert" className="rounded-lg border border-amber-border bg-amber-bg p-2.5 text-xs leading-5 text-amber">
        <div className="font-semibold">
          {payload.clarification.reason === "target_missing" ? "未找到指定的分支或工作树" : "指定的工作树当前不可访问"}
        </div>
        <div className="mt-1">影响范围：本次请求未匹配到可执行目标；副作用状态：未影响任何仓库；下一步：请刷新 Git 协同面板核对后再发起。</div>
      </div>
    );
  }

  // 后端 GitCollabRpc 将完整的 GitOperationTargetPlan[] 放在 payload.details 中，
  // payload.targets 仅携带已选的 { targetKey, paths } 映射；同时兼容 plan.targets 与轻量 rawTargets。
  const approvedPathsByKey = new Map<string, string[]>();
  for (const row of payload.targets ?? []) {
    if (row.targetKey && Array.isArray(row.paths)) {
      approvedPathsByKey.set(row.targetKey, row.paths);
    }
  }
  const targets = plan?.targets?.length ? plan.targets : payload.details ?? [];
  const rawTargets = payload.targets ?? [];
  const effects = payload.effects ?? plan?.effects;
  const excludes = payload.excludes ?? plan?.excludes ?? [];
  const commitMessage = payload.message ?? plan?.message;

  return (
    <div className="mb-2 space-y-2 text-xs leading-5">
      {/* 动作边界声明 + Bot / 自然语言来源标识 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <ActionBadge action={action} />
        {payload.botName && (
          <span className="inline-flex items-center gap-1 rounded bg-amber-bg px-1.5 py-0.5 text-[11px] font-medium text-amber">
            <ShieldAlert size={11} aria-hidden />
            由 @{payload.botName} 请求 · 需人工审批
          </span>
        )}
        {!payload.botName && payload.identity && (
          <span className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-0.5 text-[11px] font-medium text-fg-muted">
            本机对话申请 · 聊天文本不可替代批准
          </span>
        )}
        {(payload.repoName || plan?.repo.name) && (
          <span className="text-[11px] text-fg-muted">
            仓库：<strong className="font-medium text-fg">{payload.repoName ?? plan?.repo.name}</strong>
            {(payload.repoPath ?? plan?.repo.primaryWorktree) && (
              <span className="ml-1 font-code text-fg-faint">
                ({compactPathSuffix((payload.repoPath ?? plan?.repo.primaryWorktree)!, 2)})
              </span>
            )}
          </span>
        )}
      </div>

      {/* 未支持的破坏性丢弃阻断横幅 */}
      {unsupportedDiscard && (
        <div role="alert" className="rounded-lg border border-red/35 bg-red-bg px-2.5 py-2 text-[11.5px] text-red">
          <div className="font-semibold">后端当前未开放 Git 协同破坏性丢弃（UNSUPPORTED_BY_SOURCE）</div>
          <div>请拒绝此申请，仓库未发生任何变化。如需恢复单文件改动，请在差异审阅面板逐文件操作。</div>
        </div>
      )}

      {/* 审批失效 / 并发过期横幅 */}
      {(stale || expired) && (
        <div role="alert" className="rounded-lg border border-amber-border bg-amber-bg px-2.5 py-2 text-[11.5px] text-amber">
          <div className="font-semibold">
            {stale ? "目标仓库快照已变化，当前审批已作废" : "该审批已过期，未执行任何操作"}
          </div>
          <div>请拒绝此旧审批并重新生成最新计划确认卡（系统不会自动重放）。</div>
        </div>
      )}

      {/* 范围歧义澄清（如「提交所有分支修改的代码」） */}
      {payload.clarification?.reason === "ambiguous_scope" && (
        <div className="space-y-2 rounded-lg border border-line bg-subtle/40 p-2.5">
          <div className="rounded bg-amber-bg px-2 py-1 text-[11.5px] font-medium text-amber">
            本次仅执行本地提交：不会合并到其他分支，不会推送到远端。
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-fg">
            <ChoiceCheck
              checked={includeUntracked}
              onChange={(checked) => {
                setIncludeUntracked(checked);
                onConfirmScope?.([...pickedTargets], checked);
              }}
            />
            <span>包含未跟踪文件（默认关闭）</span>
          </label>
        </div>
      )}

      {/* 逐项作用对象 */}
      {targets.length > 0 ? (
        <ul className="m-0 divide-y divide-line rounded-lg border border-line bg-subtle/30 pl-0 list-none">
          {targets.map((target) => {
            if (isCommitTarget(target)) {
              const approvedPaths = approvedPathsByKey.get(target.targetKey);
              const activePaths = approvedPaths ?? target.files.filter(f => f.selected).map(f => f.path);
              const tracked = target.files.filter((f) => f.group !== "untracked").length;
              const untracked = target.files.filter((f) => f.group === "untracked").length;
              const targetMessage = target.message ?? commitMessage;
              return (
                <li key={target.targetKey} className="space-y-1 px-2.5 py-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-code font-medium text-fg">{target.branch}</span>
                    <span className="rounded bg-subtle px-1.5 py-0.5 text-[10.5px] text-fg-muted">
                      {sourceLabel(target.source)}
                    </span>
                    {target.source === "external" && (
                      <span className="inline-flex items-center gap-0.5 rounded bg-amber-bg px-1.5 py-0.5 text-[10.5px] text-amber">
                        <ExternalLink size={10} aria-hidden />
                        外部工作树
                      </span>
                    )}
                    <span className="text-[11px] text-fg-muted">
                      已跟踪 {tracked} · 未跟踪 {untracked}
                      {approvedPaths ? ` · 本次纳入 ${approvedPaths.length} 个文件` : ""}
                    </span>
                  </div>
                  {target.worktreePath && (
                    <div className="truncate font-code text-[11px] text-fg-faint" title={target.worktreePath}>
                      {compactPathSuffix(target.worktreePath, 3)}
                    </div>
                  )}
                  {targetMessage && (
                    <div className="text-[11px] text-fg-muted">
                      提交说明：<span className="text-fg">{targetMessage}</span>
                    </div>
                  )}
                  {activePaths.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {activePaths.slice(0, 6).map((file) => (
                        <code
                          key={file}
                          className="max-w-full break-all rounded bg-surface px-1.5 py-0.5 font-code text-[10.5px] text-fg-muted"
                        >
                          {file}
                        </code>
                      ))}
                      {activePaths.length > 6 && (
                        <details className="w-full min-w-0 text-[11px] text-fg-muted">
                          <summary className="cursor-pointer">查看其余 {activePaths.length - 6} 个文件</summary>
                          <pre className="whitespace-pre-wrap break-all font-code">{activePaths.slice(6).join("\n")}</pre>
                        </details>
                      )}
                    </div>
                  )}
                </li>
              );
            }
            if (isMergeTarget(target)) {
              return (
                <li key={target.targetKey} className="space-y-0.5 px-2.5 py-1.5">
                  <div className="font-code font-medium text-fg">
                    {target.sourceBranch} ({target.sourceSha.slice(0, 7)}) → {target.targetBranch} ({target.targetSha.slice(0, 7)})
                  </div>
                  <div className="text-[11px] text-fg-muted">
                    {target.commits.length} 个提交 · 影响 {target.changedFiles} 个文件
                    {target.strategy === "temp-integration-branch" ? " · 临时集成分支" : ""}
                    {target.targetProtected ? " · 目标为受保护分支" : ""}
                    {target.wouldConflict ? ` · 预检冲突 ${target.conflicts.length} 个文件` : ""}
                  </div>
                </li>
              );
            }
            if (isPushTarget(target)) {
              return (
                <li key={target.targetKey} className="space-y-0.5 px-2.5 py-1.5">
                  <div className="break-all font-code font-medium text-fg">
                    {target.localBranch} → {target.remote}/{target.remoteBranch}
                  </div>
                  <div className="text-[11px] text-fg-muted">
                    将推送 {target.commits.length} 个提交
                    {target.createsRemoteBranch ? " · 新建远端分支" : ""}
                    {target.setUpstream ? " · 设置上游" : ""}
                    {target.targetProtected ? " · 受保护分支" : ""}
                    {" · "}已禁用 --force
                  </div>
                  <div className="break-all font-code text-[11px] text-fg-muted">
                    {target.beforeRemoteSha?.slice(0, 12) ?? "新分支"} → {target.localSha.slice(0, 12)}
                  </div>
                  {target.commits.length > 0 && (
                    <details open={target.commits.length <= 3} className="text-[11px] text-fg-muted">
                      <summary className="cursor-pointer">待推送提交</summary>
                      <pre className="whitespace-pre-wrap break-all font-code">{target.commits.map(
                        item => item.sha.slice(0, 12) + "  " + item.subject
                      ).join("\n")}</pre>
                    </details>
                  )}
                </li>
              );
            }
            return (
              <li key={target.targetKey} className="px-2.5 py-1.5">
                <div className="font-code font-medium text-red">
                  {target.branch} · 恢复 {target.trackedRestore.length} · 永久删除 {target.untrackedDelete.length}
                </div>
              </li>
            );
          })}
        </ul>
      ) : rawTargets.length > 0 ? (
        <ul className="m-0 divide-y divide-line rounded-lg border border-line bg-subtle/30 pl-0 list-none">
          {rawTargets.map((t, idx) => {
            const key = t.targetKey ?? String(idx);
            const checked = pickedTargets.has(key);
            return (
              <li key={key} className="flex items-start gap-2 px-2.5 py-1.5">
                {payload.clarification?.reason === "ambiguous_scope" && (
                  <ChoiceCheck
                    checked={checked}
                    onChange={(next) => {
                      const copy = new Set(pickedTargets);
                      if (next) copy.add(key);
                      else copy.delete(key);
                      setPickedTargets(copy);
                      onConfirmScope?.([...copy], includeUntracked);
                    }}
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 font-code font-medium text-fg">
                    {t.sourceBranch && t.targetBranch ? (
                      <span>
                        {t.sourceBranch} → {t.targetBranch}
                      </span>
                    ) : t.remote && t.remoteBranch ? (
                      <span>
                        {t.branch ?? ""} → {t.remote}/{t.remoteBranch}
                      </span>
                    ) : (
                      <span>{t.branch ?? compactPathSuffix(t.worktreePath ?? t.targetKey ?? "目标")}</span>
                    )}
                    {t.targetProtected && (
                      <span className="rounded bg-amber-bg px-1.5 py-0.5 font-sans text-[10.5px] text-amber">
                        受保护分支
                      </span>
                    )}
                    {t.paths && t.paths.length > 0 && (
                      <span className="font-sans text-[11px] font-normal text-fg-muted">
                        已选 {t.paths.length} 个文件
                      </span>
                    )}
                  </div>
                  {t.worktreePath && (
                    <div className="truncate font-code text-[11px] text-fg-faint">{compactPathSuffix(t.worktreePath, 3)}</div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="flex items-center gap-1.5 rounded-lg bg-subtle/40 px-2.5 py-1.5 text-[11px] text-fg-muted">
          <AlertTriangle size={12} aria-hidden />
          <span>{actionTitle(action, 1)}</span>
        </div>
      )}

      {/* 预计副作用四宫格（真实后端 payload.effects 或 plan.effects） */}
      {effects && (
        <dl className="m-0 grid grid-cols-2 gap-1.5 text-[11px]">
          <div className="rounded border border-line bg-subtle/30 px-2 py-1">
            <dt className="text-fg-faint">改动工作区</dt>
            <dd className="m-0 font-medium text-fg">{effects.touchesWorktree ? "是" : "否"}</dd>
          </div>
          <div className="rounded border border-line bg-subtle/30 px-2 py-1">
            <dt className="text-fg-faint">生成新提交</dt>
            <dd className="m-0 font-medium text-fg">{effects.createsCommit ? "是" : "否"}</dd>
          </div>
          <div
            className={`rounded border px-2 py-1 ${
              effects.leavesMachine ? "border-amber-border bg-amber-bg text-amber" : "border-line bg-subtle/30"
            }`}
          >
            <dt className={effects.leavesMachine ? "opacity-85" : "text-fg-faint"}>离开本机（上传远端）</dt>
            <dd className="m-0 font-medium">{effects.leavesMachine ? "是" : "否"}</dd>
          </div>
          <div className="rounded border border-line bg-subtle/30 px-2 py-1">
            <dt className="text-fg-faint">可撤销性</dt>
            <dd className="m-0 font-medium text-fg">{effects.reversible ? "可回退" : "不可撤销"}</dd>
          </div>
        </dl>
      )}

      {/* 自然语言审批执行提示：批准不直接执行，需在当前会话发送执行命令 */}
      {payload.identity && payload.planId && !stale && !expired && !unsupportedDiscard && (
        <div className="rounded-lg border border-line bg-subtle/40 px-2.5 py-1.5 text-[11px] text-fg-muted">
          批准后点击“发送执行命令”，也可在本会话发送{" "}
          <code className="break-all font-code text-fg">执行已审批计划 {payload.planId}</code> 完成本次操作。
        </div>
      )}

      {/* 排除说明与指纹/有效期标识 */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-faint">
        <span>
          {payload.excludesSummary ??
            (excludes.length
              ? `明确不处理：${excludes.map((e) => e.label).join("、")}`
              : "未列出的其他分支、工作树与远端均不受影响")}
        </span>
        <span className="flex flex-wrap items-center gap-2 font-code tabular-nums">
          {(payload.planFingerprint ?? plan?.planFingerprint ?? plan?.planId) && (
            <span>指纹 {(payload.planFingerprint ?? plan?.planFingerprint ?? plan?.planId)!.slice(0, 10)}</span>
          )}
          {expiresAt && <span>有效至 {formatExactTime(expiresAt)}</span>}
        </span>
      </div>
    </div>
  );
}
