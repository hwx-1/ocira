"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  GitCommitHorizontal,
  GitMerge,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Upload
} from "lucide-react";
import type {
  GitBranchView,
  GitOperationError,
  GitOperationPlan
} from "@myagent/protocol-sdk";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  compactPath,
  formatRemoteFourPartError,
  isRemoteCommitTarget,
  isRemoteMergeTarget,
  isRemotePushTarget,
  remoteActionHeadline,
  remoteSourceLabel
} from "./remote-git-collab-model";

interface RemoteGitPlanCardProps {
  hostName: string;
  plan: GitOperationPlan | null;
  loading: boolean;
  peerOnline: boolean;
  remoteAllowGitWrite: boolean;
  planError: GitOperationError | null;
  staleError: GitOperationError | null;
  branches: GitBranchView[];
  onRecomputeMerge?: (sourceBranch: string, targetBranch: string, allowTempIntegration: boolean) => void;
  onRecomputePush?: (branch: string, remote: string, setUpstream: boolean) => void;
  onReloadPlan: () => void;
  onBack: () => void;
  onConfirmCommit: (params: {
    plan: GitOperationPlan;
    targets: Array<{ targetKey: string; paths: string[] }>;
    message: string;
    confirmToken?: string;
  }) => void;
  onConfirmMerge: (params: { plan: GitOperationPlan; targetKey: string; confirmToken?: string }) => void;
  onConfirmPush: (params: { plan: GitOperationPlan; targetKey: string; confirmToken?: string }) => void;
}

/**
 * 远程分阶段审批与计划确认卡（/remote 手机单栏适配）。
 * 远程永久禁止「丢弃改动」，且必须满足本机开启 remoteAllowGitWrite + 逐次确认。
 */
function initRemoteTargets(plan: GitOperationPlan | null): Set<string> {
  const tSet = new Set<string>();
  if (!plan) return tSet;
  for (const t of plan.targets) {
    if (!t.blockReason) tSet.add(t.targetKey);
  }
  return tSet;
}

function initRemoteFiles(plan: GitOperationPlan | null): Record<string, Set<string>> {
  const fMap: Record<string, Set<string>> = {};
  if (!plan) return fMap;
  for (const t of plan.targets) {
    if (isRemoteCommitTarget(t)) {
      const s = new Set<string>();
      for (const f of t.files) {
        if (f.selected && f.group !== "untracked" && f.group !== "conflict") s.add(f.path);
      }
      fMap[t.targetKey] = s;
    }
  }
  return fMap;
}

export function RemoteGitPlanCard({
  hostName,
  plan,
  loading,
  peerOnline,
  remoteAllowGitWrite,
  planError,
  staleError,
  branches,
  onRecomputeMerge,
  onRecomputePush,
  onReloadPlan,
  onBack,
  onConfirmCommit,
  onConfirmMerge,
  onConfirmPush
}: RemoteGitPlanCardProps) {
  const [selectedTargets, setSelectedTargets] = useState<Set<string>>(() => initRemoteTargets(plan));
  const [selectedFiles, setSelectedFiles] = useState<Record<string, Set<string>>>(() => initRemoteFiles(plan));
  const [commitMessage, setCommitMessage] = useState(() => plan?.message ?? "");
  const [secondaryAck, setSecondaryAck] = useState(false);
  const [allowTempInteg, setAllowTempInteg] = useState(() =>
    Boolean(plan?.targets.some((t) => isRemoteMergeTarget(t) && t.strategy === "temp-integration-branch"))
  );
  const [tryConflictMerge, setTryConflictMerge] = useState(false);
  const [expiredAt, setExpiredAt] = useState<number>();

  useEffect(() => {
    if (!plan) return;
    setSelectedTargets(initRemoteTargets(plan));
    setSelectedFiles(initRemoteFiles(plan));
    setCommitMessage(plan.message ?? "");
    setSecondaryAck(false);
    setTryConflictMerge(false);
    setAllowTempInteg(plan.targets.some((t) => isRemoteMergeTarget(t) && t.strategy === "temp-integration-branch"));
    const remaining = plan.expiresAt - Date.now();
    if (remaining <= 0) {
      setExpiredAt(plan.expiresAt);
      return;
    }
    const timer = setTimeout(() => setExpiredAt(plan.expiresAt), remaining);
    return () => clearTimeout(timer);
  }, [plan]);

  const activeTargets = useMemo(
    () => (plan ? plan.targets.filter((t) => selectedTargets.has(t.targetKey)) : []),
    [plan, selectedTargets]
  );

  if (loading) {
    return (
      <Card>
        <CardContent className="flex items-center gap-2 py-8 text-xs text-muted-foreground" role="status">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          正在向桌面端 {hostName} 请求只读预检计划…
        </CardContent>
      </Card>
    );
  }

  if (planError && !plan) {
    const four = formatRemoteFourPartError(planError);
    return (
      <Card>
        <CardContent className="space-y-2 pt-4 text-xs">
          <div role="alert" className="rounded-lg border border-[var(--danger-border)] bg-[var(--danger-bg)] p-3 text-[var(--danger-fg)]">
            <div className="font-semibold">{four.what}</div>
            <div className="mt-1">影响范围：{four.scope}</div>
            <div>副作用状态：{four.sideEffect}</div>
            <div>下一步：{four.nextStep}</div>
          </div>
          <div className="flex gap-2">
            <Button type="button" variant="outline" className="min-h-10 flex-1" onClick={onBack}>
              返回
            </Button>
            <Button type="button" className="min-h-10 flex-1 gap-1" onClick={onReloadPlan}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              重新检测
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (!plan) return null;

  // 远程永不渲染丢弃计划确认（PRD Q3 / AC-26）
  if (plan.action === "discard") {
    return (
      <Card>
        <CardContent className="space-y-3 pt-4 text-xs">
          <div role="alert" className="rounded-lg border border-[var(--danger-border)] bg-[var(--danger-bg)] p-3 text-[var(--danger-fg)]">
            远程端永久禁止「丢弃改动」操作，请在桌面端本机执行。
          </div>
          <Button type="button" variant="outline" className="min-h-10 w-full" onClick={onBack}>
            返回 Git 协同
          </Button>
        </CardContent>
      </Card>
    );
  }

  const mergeTarget = plan.targets.length === 1 && isRemoteMergeTarget(plan.targets[0]) ? plan.targets[0] : null;
  const pushTarget = plan.targets.length === 1 && isRemotePushTarget(plan.targets[0]) ? plan.targets[0] : null;
  const expired = expiredAt === plan.expiresAt || Date.now() >= plan.expiresAt;
  const invalidCard = Boolean(staleError) || expired;
  const blockedTargets = plan.targets.filter((t) => Boolean(t.blockReason));
  const hasBlockingError =
    blockedTargets.length > 0 &&
    (plan.targets.length === 1 || activeTargets.some((t) => Boolean(t.blockReason)) || activeTargets.length === 0);
  const needsSecondary = Boolean(
    plan.requiresSecondConfirm || activeTargets.some((t) => "requiresSecondConfirm" in t && t.requiresSecondConfirm)
  );
  const commitReadyCount =
    plan.action === "commit"
      ? activeTargets.filter((t) => isRemoteCommitTarget(t) && (selectedFiles[t.targetKey]?.size ?? 0) > 0).length
      : activeTargets.length;

  const canConfirm =
    peerOnline &&
    remoteAllowGitWrite &&
    !plan.repo.isolated &&
    !invalidCard &&
    commitReadyCount > 0 &&
    !hasBlockingError &&
    (plan.action !== "commit" || Boolean(commitMessage.trim())) &&
    (!needsSecondary || secondaryAck) &&
    (!mergeTarget?.wouldConflict || tryConflictMerge);

  const handleConfirm = () => {
    if (!canConfirm) return;
    if (plan.action === "commit") {
      const targets = activeTargets
        .filter(isRemoteCommitTarget)
        .map((t) => ({ targetKey: t.targetKey, paths: [...(selectedFiles[t.targetKey] ?? [])] }))
        .filter((t) => t.paths.length > 0);
      const token = activeTargets.find((t) => t.secondConfirmToken)?.secondConfirmToken;
      onConfirmCommit({ plan, targets, message: commitMessage.trim(), confirmToken: needsSecondary ? token : undefined });
      return;
    }
    if (plan.action === "merge" && mergeTarget) {
      onConfirmMerge({
        plan,
        targetKey: mergeTarget.targetKey,
        confirmToken: needsSecondary ? mergeTarget.secondConfirmToken : undefined
      });
      return;
    }
    if (plan.action === "push" && pushTarget) {
      onConfirmPush({
        plan,
        targetKey: pushTarget.targetKey,
        confirmToken: needsSecondary ? pushTarget.secondConfirmToken : undefined
      });
    }
  };

  return (
    <Card>
      <CardHeader className="space-y-2 pb-3">
        <div className="flex items-center justify-between gap-2">
          <Button type="button" size="sm" variant="ghost" className="min-h-10 gap-1 px-2" onClick={onBack}>
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            返回
          </Button>
          <span className="font-mono text-[11px] text-muted-foreground">快照 {plan.planId.slice(0, 10)}</span>
        </div>
        <CardTitle className="flex items-center gap-2 text-sm">
          {plan.action === "commit" && <GitCommitHorizontal className="h-4 w-4" aria-hidden="true" />}
          {plan.action === "merge" && <GitMerge className="h-4 w-4" aria-hidden="true" />}
          {plan.action === "push" && <Upload className="h-4 w-4 text-[var(--warning-fg)]" aria-hidden="true" />}
          <span>{remoteActionHeadline(plan.action, activeTargets.length || plan.targets.length)}</span>
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          来自电脑 {hostName} · 仓库 <strong className="text-foreground">{plan.repo.name}</strong>（
          <code className="font-mono">{compactPath(plan.repo.primaryWorktree, 2)}</code>）
        </p>
      </CardHeader>

      <CardContent className="space-y-3 text-xs">
        {!remoteAllowGitWrite && (
          <div role="alert" className="rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-[var(--warning-fg)]">
            当前为远程只读模式：本机桌面端未开启「允许远程 Git 写操作」，无法在远端确认执行。
          </div>
        )}

        {invalidCard && (
          <div role="alert" className="space-y-2 rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-[var(--warning-fg)]">
            {(() => {
              const four = formatRemoteFourPartError(
                staleError ?? { code: "PLAN_EXPIRED", message: "确认卡已超过有效期" }
              );
              return (
                <>
                  <div className="font-semibold">{four.what}</div>
                  <div>副作用状态：{four.sideEffect}</div>
                  <Button type="button" size="sm" className="min-h-10 gap-1" onClick={onReloadPlan}>
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    重新加载最新状态并生成新确认卡
                  </Button>
                </>
              );
            })()}
          </div>
        )}

        {/* 预计副作用四宫格 */}
        <div className="grid grid-cols-2 gap-2" aria-label="预计副作用">
          <div className="rounded-lg border border-border bg-surface p-2">
            <div className="text-[11px] text-muted-foreground">改动工作区文件</div>
            <div className="mt-0.5 font-medium">{plan.effects.touchesWorktree ? "是" : "否"}</div>
          </div>
          <div className="rounded-lg border border-border bg-surface p-2">
            <div className="text-[11px] text-muted-foreground">生成新提交</div>
            <div className="mt-0.5 font-medium">{plan.effects.createsCommit ? "是" : "否"}</div>
          </div>
          <div
            className={`rounded-lg border p-2 ${
              plan.effects.leavesMachine
                ? "border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning-fg)]"
                : "border-border bg-surface"
            }`}
          >
            <div className="text-[11px] opacity-80">离开本机（上传远端）</div>
            <div className="mt-0.5 font-medium">{plan.effects.leavesMachine ? "是" : "否"}</div>
          </div>
          <div className="rounded-lg border border-border bg-surface p-2">
            <div className="text-[11px] text-muted-foreground">可撤销性</div>
            <div className="mt-0.5 font-medium">{plan.effects.reversible ? "可回退" : "不可撤销"}</div>
          </div>
        </div>

        {/* 提交目标与文件选择 */}
        {plan.action === "commit" && (
          <div className="space-y-2.5">
            {plan.targets.filter(isRemoteCommitTarget).map((target) => {
              const checked = selectedTargets.has(target.targetKey);
              const fSet = selectedFiles[target.targetKey] ?? new Set<string>();
              return (
                <div key={target.targetKey} className="rounded-lg border border-border p-2.5">
                  <label className="flex min-h-10 cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      className="h-4 w-4"
                      checked={checked}
                      disabled={Boolean(target.blockReason) || invalidCard}
                      onChange={(e) => {
                        const next = new Set(selectedTargets);
                        if (e.target.checked) next.add(target.targetKey);
                        else next.delete(target.targetKey);
                        setSelectedTargets(next);
                      }}
                    />
                    <span className="font-mono font-medium">{target.branch}</span>
                    <span className="rounded bg-secondary px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                      {remoteSourceLabel(target.source)}
                    </span>
                  </label>
                  <ul className="mt-1 space-y-1">
                    {target.files.map((file) => (
                      <li key={file.path} className="flex items-center gap-2 py-0.5">
                        <input
                          type="checkbox"
                          className="h-4 w-4"
                          checked={fSet.has(file.path)}
                          disabled={!checked || file.group === "conflict" || invalidCard}
                          onChange={(e) => {
                            setSelectedFiles((prev) => {
                              const copy = new Set(prev[target.targetKey] ?? []);
                              if (e.target.checked) copy.add(file.path);
                              else copy.delete(file.path);
                              return { ...prev, [target.targetKey]: copy };
                            });
                          }}
                        />
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{file.path}</span>
                        <span className="shrink-0 text-[10.5px] text-muted-foreground">
                          {file.group === "untracked" ? "未跟踪" : file.group === "staged" ? "已暂存" : file.group === "conflict" ? "冲突" : "已修改"}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}

            <div>
              <label htmlFor="remote-commit-message" className="mb-1 block font-medium">
                提交信息（必填）
              </label>
              <textarea
                id="remote-commit-message"
                rows={2}
                value={commitMessage}
                disabled={invalidCard}
                onChange={(e) => setCommitMessage(e.target.value)}
                placeholder="请输入本次本地提交信息"
                className="w-full rounded-lg border border-input bg-background p-2.5 text-xs"
              />
            </div>
          </div>
        )}

        {/* 合并目标 */}
        {plan.action === "merge" && mergeTarget && (
          <div className="space-y-2 rounded-lg border border-border p-3">
            {onRecomputeMerge && branches.length > 1 && (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">源分支</span>
                  <select
                    className="h-10 w-full rounded-lg border border-input bg-background px-2 font-mono text-xs"
                    value={mergeTarget.sourceBranch}
                    onChange={(e) => onRecomputeMerge(e.target.value, mergeTarget.targetBranch, allowTempInteg)}
                  >
                    {branches.map((b) => (
                      <option key={b.name} value={b.name}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">目标分支</span>
                  <select
                    className="h-10 w-full rounded-lg border border-input bg-background px-2 font-mono text-xs"
                    value={mergeTarget.targetBranch}
                    onChange={(e) => onRecomputeMerge(mergeTarget.sourceBranch, e.target.value, allowTempInteg)}
                  >
                    {branches.map((b) => (
                      <option key={b.name} value={b.name}>
                        {b.name}
                        {b.protected ? "（受保护）" : ""}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
            <div className="font-mono font-medium">
              {mergeTarget.sourceBranch} ({mergeTarget.sourceSha.slice(0, 7)}) → {mergeTarget.targetBranch} ({mergeTarget.targetSha.slice(0, 7)})
            </div>
            <div className="text-muted-foreground">
              待合入提交 {mergeTarget.commits.length} 个 · 影响 {mergeTarget.changedFiles} 个文件 · 仅本地合并，不自动推送
            </div>
            {mergeTarget.blockReason?.code === "NO_TARGET_WORKTREE" && onRecomputeMerge && (
              <label className="flex min-h-10 cursor-pointer items-center gap-2 rounded bg-[var(--warning-bg)] p-2 text-[var(--warning-fg)]">
                <input
                  type="checkbox"
                  className="h-4 w-4"
                  checked={allowTempInteg}
                  onChange={(e) => {
                    setAllowTempInteg(e.target.checked);
                    onRecomputeMerge(mergeTarget.sourceBranch, mergeTarget.targetBranch, e.target.checked);
                  }}
                />
                <span>显式启用临时集成分支完成本地合并</span>
              </label>
            )}
            {mergeTarget.wouldConflict && (
              <div role="alert" className="space-y-1.5 rounded-lg border border-[var(--danger-border)] bg-[var(--danger-bg)] p-2.5 text-[var(--danger-fg)]">
                <div className="font-semibold">预检发现 {mergeTarget.conflicts.length} 个冲突文件</div>
                <ul className="list-disc pl-4 font-mono text-[11px]">
                  {mergeTarget.conflicts.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
                <label className="flex min-h-10 cursor-pointer items-center gap-2 text-foreground">
                  <input
                    type="checkbox"
                    className="h-4 w-4"
                    checked={tryConflictMerge}
                    onChange={(e) => setTryConflictMerge(e.target.checked)}
                  />
                  <span>仍尝试合并（遇冲突立即停止，不自动解决）</span>
                </label>
              </div>
            )}
          </div>
        )}

        {/* 推送目标 */}
        {plan.action === "push" && pushTarget && (
          <div className="space-y-2 rounded-lg border border-border p-3">
            {onRecomputePush && branches.length > 1 && (
              <label className="block space-y-1">
                <span className="text-[11px] text-muted-foreground">推送分支</span>
                <select
                  className="h-10 w-full rounded-lg border border-input bg-background px-2 font-mono text-xs"
                  value={pushTarget.localBranch}
                  onChange={(e) => onRecomputePush(e.target.value, pushTarget.remote, pushTarget.setUpstream)}
                >
                  {branches.map((b) => (
                    <option key={b.name} value={b.name}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="font-mono font-medium">
              {pushTarget.localBranch} → {pushTarget.remote}/{pushTarget.remoteBranch}
            </div>
            <div className="text-muted-foreground">
              将推送 {pushTarget.commits.length} 个提交 · 不使用强制推送（--force 已禁用）
            </div>
          </div>
        )}

        {/* 明确不会处理 */}
        {plan.excludes.length > 0 && (
          <div className="rounded-lg border border-border bg-surface p-2.5 text-[11px] text-muted-foreground">
            <span className="font-medium text-foreground">明确不会处理：</span>
            {plan.excludes.map((e) => `${e.label}（${e.reason}）`).join("；")}
          </div>
        )}

        {/* 预检结论 */}
        {hasBlockingError ? (
          <div role="alert" className="rounded-lg border border-[var(--danger-border)] bg-[var(--danger-bg)] p-2.5 text-[var(--danger-fg)]">
            <div className="flex items-center gap-1.5 font-semibold">
              <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
              预检阻断：{blockedTargets[0].blockReason?.message}
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-1.5 rounded-lg border border-[var(--success-border)] bg-[var(--success-bg)] px-2.5 py-2 text-[var(--success-fg)]">
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>预检通过，可执行本次计划。</span>
          </div>
        )}

        {/* 二次确认勾选（受保护分支 / 外部工作树 / 新建远端分支） */}
        {needsSecondary && (
          <label className="flex min-h-10 cursor-pointer items-start gap-2 rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] p-2.5 text-[var(--warning-fg)]">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0"
              checked={secondaryAck}
              onChange={(e) => setSecondaryAck(e.target.checked)}
            />
            <span>
              <AlertTriangle className="mr-1 inline h-3.5 w-3.5" aria-hidden="true" />
              我已知晓本次涉及受保护分支、外部工具工作树或新建远端分支，确认仅执行上述计划项。
            </span>
          </label>
        )}

        {/* 底部大触控热区按钮（≥40px） */}
        <div className="flex flex-col gap-2 pt-1 sm:flex-row">
          <Button type="button" variant="outline" className="min-h-10 flex-1" onClick={onBack}>
            取消（不执行）
          </Button>
          <Button type="button" className="min-h-10 flex-1" disabled={!canConfirm} onClick={handleConfirm}>
            {plan.action === "commit"
              ? `确认提交 ${commitReadyCount} 个工作树（不推送）`
              : plan.action === "merge"
                ? "确认本地合并（不推送）"
                : `确认推送至 ${pushTarget?.remote ?? "origin"}/${pushTarget?.remoteBranch ?? ""}`}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
