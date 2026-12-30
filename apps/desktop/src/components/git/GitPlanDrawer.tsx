import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldAlert,
  X
} from "lucide-react";
import type {
  GitBranchView,
  GitOperationError,
  GitOperationPlan
} from "@myagent/protocol-sdk";
import { CommitPlanTarget } from "./CommitPlanTarget";
import { BranchPlanPreview } from "./BranchPlanPreview";
import {
  actionConfirmButtonLabel,
  actionTitle,
  compactPathSuffix,
  formatExactTime,
  formatFourPartError,
  isCommitTarget,
  isDiscardTarget,
  isMergeTarget,
  isPushTarget
} from "./git-collab-model";
import { GitSecondaryConfirmModal, type SecondaryConfirmConfig } from "./GitSecondaryConfirmModal";

export interface CommitExecutionRequest {
  plan: GitOperationPlan;
  targets: Array<{ targetKey: string; paths: string[]; message: string }>;
  confirmToken?: string;
}

export interface SingleTargetExecutionRequest {
  plan: GitOperationPlan;
  targetKey: string;
  confirmToken?: string;
}

interface GitPlanDrawerProps {
  plan: GitOperationPlan | null;
  loading?: boolean;
  connected: boolean;
  planError?: GitOperationError | null;
  staleError?: GitOperationError | null;
  originBadge?: string;
  branches?: GitBranchView[];
  /** 合并计划参数重算（切换源/目标分支或开启临时集成分支） */
  onRecomputeMergePlan?: (sourceBranch: string, targetBranch: string, allowTempIntegration: boolean) => void;
  /** 推送计划参数重算（切换分支/远端/设置上游） */
  onRecomputePushPlan?: (branch: string, remote: string, setUpstream: boolean) => void;
  /** 触发 AI 生成提交信息（可选） */
  onDraftCommitMessage?: (worktreePath: string, paths: string[]) => Promise<string | null>;
  approvalOnExecute?: boolean;
  initialPaths?: string[];
  previousSelection?: CommitExecutionRequest["targets"];
  /** 点击重新加载最新状态并生成新确认卡（用于 PLAN_STALE / APPROVAL_EXPIRED） */
  onReloadPlan: () => void;
  onCancel: () => void;
  onExecuteCommit: (req: CommitExecutionRequest) => void;
  onExecuteMerge: (req: SingleTargetExecutionRequest) => void;
  onExecutePush: (req: SingleTargetExecutionRequest) => void;
  onExecuteDiscard: (req: SingleTargetExecutionRequest) => void;
}

function initialMessages(plan: GitOperationPlan | null, prior?: CommitExecutionRequest["targets"]) {
  return Object.fromEntries((plan?.targets ?? []).filter(isCommitTarget).map(t => [
    t.targetKey, prior?.find(row => row.targetKey === t.targetKey)?.message ?? t.message ?? plan?.message ?? ""
  ]));
}

function buildInitialTargets(plan: GitOperationPlan | null, prior?: CommitExecutionRequest["targets"]): Set<string> {
  const next = new Set<string>();
  if (!plan) return next;
  for (const t of plan.targets) {
    if (!t.blockReason && (!prior || !isCommitTarget(t) || prior.some(row => row.targetKey === t.targetKey))) next.add(t.targetKey);
  }
  return next;
}

export function buildInitialFiles(plan: GitOperationPlan | null, initialPaths?: string[], prior?: CommitExecutionRequest["targets"]): Record<string, Set<string>> {
  const next: Record<string, Set<string>> = {};
  if (!plan) return next;
  for (const t of plan.targets) {
    if (isCommitTarget(t)) {
      // A refresh may remove reviewed paths or add new ones. Never expand the
      // previous selection or opt into an untracked file on behalf of the user.
      const reviewed = prior ? new Set(prior.find(row => row.targetKey === t.targetKey)?.paths ?? []) :
        initialPaths && new Set(initialPaths);
      const set = new Set<string>();
      for (const f of t.files) {
        // 未跟踪文件绝不默认纳入提交（PRD G1/Q1/AC-14）
        if (f.selected && f.group !== "untracked" && f.group !== "conflict" && (!reviewed || reviewed.has(f.path))) {
          set.add(f.path);
        }
      }
      next[t.targetKey] = set;
    }
  }
  return next;
}

export function GitPlanDrawer({
  plan,
  loading = false,
  connected,
  planError,
  staleError,
  originBadge,
  branches = [],
  onRecomputeMergePlan,
  onRecomputePushPlan,
  onDraftCommitMessage,
  approvalOnExecute = false,
  initialPaths,
  previousSelection,
  onReloadPlan,
  onCancel,
  onExecuteCommit,
  onExecuteMerge,
  onExecutePush,
  onExecuteDiscard
}: GitPlanDrawerProps) {
  const [selectedTargets, setSelectedTargets] = useState<Set<string>>(() => buildInitialTargets(plan, previousSelection));
  const [selectedFiles, setSelectedFiles] = useState<Record<string, Set<string>>>(() => buildInitialFiles(plan, initialPaths, previousSelection));
  const [messages, setMessages] = useState<Record<string, string>>(() => initialMessages(plan, previousSelection));
  const [expiredAt, setExpiredAt] = useState<number>();
  useEffect(() => {
    if (!plan) return;
    const timer = setTimeout(() => {
      setExpiredAt(plan.expiresAt);
      setSecondaryModal(null);
    }, Math.max(0, plan.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [plan]);
  const [secondaryModal, setSecondaryModal] = useState<{
    config: SecondaryConfirmConfig;
    onConfirmed: () => void;
  } | null>(null);

  // 切换新计划时重置选择态（未跟踪默认不勾选，阻断项默认不勾选）
  useEffect(() => {
    if (!plan) return;
    setSelectedTargets(buildInitialTargets(plan, previousSelection));
    setSelectedFiles(buildInitialFiles(plan, initialPaths, previousSelection));
    setMessages(initialMessages(plan, previousSelection));
    setSecondaryModal(null);
  }, [plan, initialPaths, previousSelection]);

  const activeTargets = useMemo(() => {
    if (!plan) return [];
    return plan.targets.filter((t) => selectedTargets.has(t.targetKey));
  }, [plan, selectedTargets]);

  const primaryTarget = activeTargets[0] ?? plan?.targets[0];
  const isStale = Boolean(staleError);
  const expired = Boolean(plan && (expiredAt === plan.expiresAt || Date.now() >= plan.expiresAt));
  const invalidCard = isStale || expired;

  if (loading) {
    return (
      <section className="flex flex-col items-center justify-center gap-2 rounded-xl border border-line bg-surface p-6 text-xs text-fg-muted">
        <Loader2 size={16} className="motion-safe:animate-spin" aria-hidden />
        <span>正在检查仓库状态…</span>
        <button type="button" data-plan-cancel className="oc-button" onClick={onCancel}>取消</button>
      </section>
    );
  }

  if (planError && !plan) {
    const notice = formatFourPartError(planError);
    return (
      <section role="alert" className="rounded-xl border border-red/35 bg-red-bg/60 p-3 text-xs leading-5">
        <div className="font-semibold text-red">{notice.what}</div>
        <div className="mt-1 text-fg-muted">影响范围：{notice.scope}</div>
        <div className="text-fg-muted">副作用状态：{notice.sideEffect}</div>
        <div className="text-fg-muted">下一步：{notice.nextStep}</div>
        <div className="mt-3 flex items-center justify-end gap-2">
          <button type="button" data-plan-cancel className="oc-button oc-button--compact px-3 text-xs" onClick={onCancel}>
            返回
          </button>
          <button type="button" className="oc-button oc-button--compact gap-1 px-3 text-xs" onClick={onReloadPlan}>
            <RefreshCw size={12} aria-hidden />
            重新检测
          </button>
        </div>
      </section>
    );
  }

  if (!plan) return null;

  // 合并计划专属信息
  const mergeTarget = plan.targets.length === 1 && isMergeTarget(plan.targets[0]) ? plan.targets[0] : null;
  const pushTarget = plan.targets.length === 1 && isPushTarget(plan.targets[0]) ? plan.targets[0] : null;
  const discardTarget = plan.targets.length === 1 && isDiscardTarget(plan.targets[0]) ? plan.targets[0] : null;

  // 是否有前置预检阻断（包含所有被阻断的目标，避免单目标阻断时误显「预检通过」）
  const blockedTargets = plan.targets.filter((t) => Boolean(t.blockReason));
  const chosen = activeTargets.filter(isCommitTarget).filter(t => selectedFiles[t.targetKey]?.size);
  const externalCommitTargets = chosen.filter(t => t.source === "external");
  const commitReadyCount = plan.action === "commit" ? chosen.length : activeTargets.length;
  const commitMessageMissing = chosen.some(t => !messages[t.targetKey]?.trim());
  const hasBlockingError =
    blockedTargets.length > 0 &&
    (plan.targets.length === 1 || activeTargets.some((t) => Boolean(t.blockReason)) || activeTargets.length === 0);
  const mergeConflict = !!mergeTarget?.wouldConflict;

  const canConfirm =
    connected &&
    !invalidCard &&
    !plan.repo.isolated &&
    !plan.needsClarification &&
    commitReadyCount > 0 &&
    !hasBlockingError &&
    !commitMessageMissing &&
    !mergeConflict &&
    !mergeTarget?.alreadyMerged &&
    !pushTarget?.remoteUnverified &&
    !(pushTarget && pushTarget.beforeRemoteSha === pushTarget.localSha && !pushTarget.setUpstream);

  const toggleFile = (targetKey: string, path: string, checked: boolean) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev[targetKey] ?? []);
      if (checked) next.add(path);
      else next.delete(path);
      return { ...prev, [targetKey]: next };
    });
  };

  const triggerExecute = () => {
    if (!canConfirm || Date.now() >= plan.expiresAt) return;

    // 1. 提交
    if (plan.action === "commit") {
      const targetsPayload = chosen.map(t => ({
        targetKey: t.targetKey, paths: [...selectedFiles[t.targetKey]], message: messages[t.targetKey].trim()
      }));
      const needsSecondary = externalCommitTargets.length > 0 || plan.requiresSecondConfirm;
      const confirmToken = externalCommitTargets[0]?.secondConfirmToken ?? activeTargets[0]?.secondConfirmToken;
      const run = () =>
        onExecuteCommit({
          plan,
          targets: targetsPayload,
          confirmToken: needsSecondary ? confirmToken : undefined
        });

      if (needsSecondary && externalCommitTargets.length > 0) {
        setSecondaryModal({
          config: {
            tone: "warn",
            title: "确认代提交外部工具工作树",
            description:
              "以下工作树来自其他工具。只提交勾选的文件，不会合并或推送。",
            details: externalCommitTargets.map(
              (t) => `${t.branch} · ${compactPathSuffix(t.worktreePath, 3)}（${selectedFiles[t.targetKey]?.size ?? 0} 个文件）`
            ),
            acknowledgementLabel: "我已知晓并允许 Ocira 提交上述外部工具工作树中的已选改动",
            confirmLabel: `确认提交 ${targetsPayload.length} 个工作树（不推送）`
          },
          onConfirmed: () => {
            setSecondaryModal(null);
            run();
          }
        });
        return;
      }
      run();
      return;
    }

    // 2. 本地合并
    if (plan.action === "merge" && mergeTarget) {
      const run = () =>
        onExecuteMerge({
          plan,
          targetKey: mergeTarget.targetKey,
          confirmToken: mergeTarget.requiresSecondConfirm ? mergeTarget.secondConfirmToken : undefined
        });

      if ((mergeTarget.targetProtected || mergeTarget.requiresSecondConfirm) && !(approvalOnExecute && plan.requiresSecondConfirm)) {
        const reasons: string[] = [];
        if (mergeTarget.targetProtected) {
          reasons.push(`目标分支 ${mergeTarget.targetBranch} 为受保护分支`);
        }
        if (mergeTarget.strategy === "temp-integration-branch") {
          reasons.push("将通过临时集成分支执行合并并快进目标分支引用");
        }
        if (mergeTarget.wouldConflict) {
          reasons.push(`预检发现 ${mergeTarget.conflicts.length} 个冲突文件，遇冲突将立即停止且不自动解决`);
        }
        setSecondaryModal({
          config: {
            tone: "warn",
            title: mergeTarget.targetProtected
              ? `二次确认：合并至受保护分支 ${mergeTarget.targetBranch}`
              : "二次确认：执行本地集成合并",
            description: `将把 ${mergeTarget.sourceBranch}（${mergeTarget.sourceSha.slice(0, 7)}）合并到 ${mergeTarget.targetBranch}（${mergeTarget.targetSha.slice(0, 7)}）。本次仅限本地合并，不会推送到远端。`,
            details: reasons,
            acknowledgementLabel: `我已知晓将变更分支 ${mergeTarget.targetBranch}（本次不推送）`,
            confirmLabel: "确认本地合并（不推送）"
          },
          onConfirmed: () => {
            setSecondaryModal(null);
            run();
          }
        });
        return;
      }
      run();
      return;
    }

    // 3. 远程推送
    if (plan.action === "push" && pushTarget) {
      const run = () =>
        onExecutePush({
          plan,
          targetKey: pushTarget.targetKey,
          confirmToken: pushTarget.requiresSecondConfirm ? pushTarget.secondConfirmToken : undefined
        });

      if (!approvalOnExecute && (pushTarget.targetProtected || pushTarget.createsRemoteBranch || pushTarget.requiresSecondConfirm)) {
        const details = [
          `远端：${pushTarget.remote}`,
          `分支映射：${pushTarget.localBranch} → ${pushTarget.remoteBranch}`,
          `提交数：${pushTarget.commits.length}（禁用 --force）`
        ];
        if (pushTarget.createsRemoteBranch) details.push("将在远端新建分支并设置上游跟踪");
        setSecondaryModal({
          config: {
            tone: "warn",
            title: pushTarget.targetProtected
              ? `二次确认：推送至受保护分支 ${pushTarget.remote}/${pushTarget.remoteBranch}`
              : `二次确认：推送并新建远端分支 ${pushTarget.remote}/${pushTarget.remoteBranch}`,
            description: "推送将把本地提交上传至远端仓库，离开本机。系统已硬禁止 --force 强制推送。",
            details,
            acknowledgementLabel: `我已知晓将把提交上传至 ${pushTarget.remote}/${pushTarget.remoteBranch}`,
            confirmLabel: `确认推送至 ${pushTarget.remote}/${pushTarget.remoteBranch}`
          },
          onConfirmed: () => {
            setSecondaryModal(null);
            run();
          }
        });
        return;
      }
      run();
      return;
    }

    // 4. 丢弃改动（始终走 danger 强确认弹窗）
    if (plan.action === "discard" && discardTarget) {
      const details = [
        `工作树：${compactPathSuffix(discardTarget.worktreePath, 3)}（${discardTarget.branch}）`,
        `恢复已跟踪文件：${discardTarget.trackedRestore.length} 个`,
        `永久删除未跟踪文件：${discardTarget.untrackedDelete.length} 个`,
        ...discardTarget.trackedRestore.slice(0, 5).map((p) => `[恢复] ${p}`),
        ...discardTarget.untrackedDelete.slice(0, 5).map((p) => `[删除] ${p}`)
      ];
      setSecondaryModal({
        config: {
          tone: "danger",
          title: "强确认：永久丢弃工作区改动",
          description: "仅处理本次计划中列出的文件，其他工作树不受影响。",
          details,
          irreversibleNote: "此操作不可撤销：未提交修改与未跟踪文件将被永久清除，无法通过 Git 恢复。",
          acknowledgementLabel: "我已知晓此操作不可撤销，确认永久丢弃上述文件改动",
          confirmLabel: "确认永久丢弃改动"
        },
        onConfirmed: () => {
          setSecondaryModal(null);
          onExecuteDiscard({
            plan,
            targetKey: discardTarget.targetKey,
            confirmToken: discardTarget.secondConfirmToken
          });
        }
      });
    }
  };

  return (
    <>
      <section
        aria-label="整合计划预览与审批确认"
        className="go-plan"
      >
        <header className="go-plan-head">
          <div>
            <h3>{plan.action === "commit" ? (plan.targets.length > 1 ? "批量提交" : "提交改动") :
              plan.action === "push" ? "推送到远端" : plan.action === "merge" ? "本地合并" : "丢弃改动"}</h3>
            <p>{plan.action === "commit" ? (plan.targets.length > 1 ? "每个工作树将生成一次本地提交，远程仓库保持不变。" : "只提交到本地分支，远程仓库保持不变。") :
              plan.action === "push" ? "核对远程分支和即将上传的提交。" : plan.action === "merge" ? "仅合并到本地分支，远程仓库保持不变。" : "未提交的修改将被清除，此操作不可撤销。"}</p>
          </div>
          <button type="button" className="oc-button" onClick={onCancel} aria-label="关闭操作预览"><X size={18} /></button>
        </header>
        <div className="go-plan-content">
          {!connected && <p role="alert">当前无法写入仓库，请检查连接或刷新状态。</p>}
          {externalCommitTargets.length > 0 && <p className="flex items-center gap-2 text-amber"><ExternalLink size={14} />包含外部工具工作树，提交前需再次确认。</p>}
          {/* 并发修改 / 审批过期失效横幅（AC-12 / AC-28） */}
          {invalidCard && (
            <div
              role="alert"
              className="rounded-lg border border-amber-border bg-amber-bg p-2.5 text-[11.5px] leading-5 text-amber"
            >
              {(() => {
                const notice = formatFourPartError(
                  staleError ?? {
                    code: "PLAN_EXPIRED",
                    message: "当前确认卡已超过 10 分钟有效期"
                  }
                );
                return (
                  <>
                    <div className="font-semibold">{notice.what}</div>
                    <div className="mt-1">影响范围：{notice.scope}</div>
                    <div>副作用状态：{notice.sideEffect}</div>
                    <div>下一步：{notice.nextStep}</div>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        className="oc-button oc-button--primary oc-button--compact gap-1 px-2.5 text-xs"
                        onClick={onReloadPlan}
                      >
                        <RefreshCw size={12} aria-hidden />
                        重新加载最新状态并生成新确认卡
                      </button>
                    </div>
                  </>
                );
              })()}
            </div>
          )}

          {plan.action === "commit" && <>
            {plan.targets.filter(isCommitTarget).map(t => <CommitPlanTarget key={t.targetKey} target={t}
              batch={plan.targets.length > 1} checked={selectedTargets.has(t.targetKey)} files={selectedFiles[t.targetKey]}
              disabled={!connected || invalidCard} message={messages[t.targetKey] ?? ""} draft={onDraftCommitMessage}
              toggle={next => setSelectedTargets(prev => {
                const copy = new Set(prev);
                if (next) copy.add(t.targetKey); else copy.delete(t.targetKey);
                return copy;
              })}
              toggleFile={(path, checked) => toggleFile(t.targetKey, path, checked)}
              edit={message => setMessages(prev => ({ ...prev, [t.targetKey]: message }))} />)}
            <p className="go-plan-tip">按文件提交当前内容，包含所选文件中尚未暂存的修改。</p>
          </>}

          {mergeTarget && <BranchPlanPreview plan={mergeTarget} branches={branches} merge={onRecomputeMergePlan} />}
          {pushTarget && <BranchPlanPreview plan={pushTarget} branches={branches} push={onRecomputePushPlan} />}
          {pushTarget?.remoteUnverified && <p role="alert">暂时无法确认远程状态，请重新检查。</p>}
          {pushTarget && pushTarget.beforeRemoteSha === pushTarget.localSha &&
            <p className="go-plan-tip">远程分支已是最新。{pushTarget.setUpstream && "继续将设置上游跟踪。"}</p>}

          {/* 丢弃计划详情 */}
          {plan.action === "discard" && discardTarget && (
            <div className="rounded-lg border border-red/35 bg-red-bg/40 p-2.5 space-y-1.5">
              <div className="font-medium text-red">
                工作树 <code className="font-code">{compactPathSuffix(discardTarget.worktreePath, 3)}</code>（{discardTarget.branch}）
              </div>
              <div className="text-[11.5px] text-fg-muted">
                将恢复 {discardTarget.trackedRestore.length} 个已跟踪文件，永久删除 {discardTarget.untrackedDelete.length} 个未跟踪文件（不可撤销）。
              </div>
              <ul className="m-0 max-h-32 space-y-0.5 overflow-y-auto rounded bg-surface/80 p-2 font-code text-[11px] list-none">
                {discardTarget.trackedRestore.map((p) => (
                  <li key={`r:${p}`} className="text-amber">
                    [恢复] {p}
                  </li>
                ))}
                {discardTarget.untrackedDelete.map((p) => (
                  <li key={`d:${p}`} className="text-red">
                    [删除] {p}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* 要素 3b：明确不会处理（默认可见摘要，可展开） */}
          {plan.excludes.length > 0 && (
            <details className="rounded-lg border border-line bg-subtle/35 px-2.5 py-2">
              <summary className="cursor-pointer text-[11.5px] font-medium text-fg-muted">
                明确不会处理（{plan.excludes.length} 项）：
                <span className="ml-1 font-normal text-fg-faint">
                  {plan.excludes.map((e) => e.label).slice(0, 3).join("、")}
                  {plan.excludes.length > 3 ? " 等" : ""} 均不受影响
                </span>
              </summary>
              <ul className="mt-1.5 space-y-1 pl-4 text-[11px] text-fg-muted list-disc">
                {plan.excludes.map((ex, idx) => (
                  <li key={idx}>
                    <span className="font-code text-fg">{ex.label}</span>：{ex.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}

          {/* 要素 6：冲突与前置预检结论 */}
          {hasBlockingError ? (
            <div role="alert" className="rounded-lg border border-red/35 bg-red-bg p-2.5 text-[11.5px] leading-5 text-red">
              {(() => {
                const notice = formatFourPartError(blockedTargets[0].blockReason!);
                return (
                  <>
                    <div className="flex items-center gap-1.5 font-semibold">
                      <ShieldAlert size={14} aria-hidden />
                      预检阻断：{notice.what}
                    </div>
                    <div className="mt-1 text-fg-muted">影响范围：{notice.scope}</div>
                    <div className="text-fg-muted">副作用状态：{notice.sideEffect}</div>
                    <div className="text-fg-muted">下一步：{notice.nextStep}</div>
                  </>
                );
              })()}
            </div>
          ) : mergeTarget?.wouldConflict ? (
            <div role="alert" className="rounded-lg border border-red/35 bg-red-bg/80 p-2.5 text-[11.5px] leading-5">
              <div className="flex items-center gap-1.5 font-semibold text-red">
                <AlertTriangle size={14} aria-hidden />
                合并预检发现 {mergeTarget.conflicts.length} 个冲突文件
              </div>
              <ul className="mt-1 list-disc pl-5 font-code text-[11px] text-fg">
                {mergeTarget.conflicts.map((path) => (
                  <li key={path}>{path}</li>
                ))}
              </ul>
              <p className="mt-1.5 text-fg-muted">请先解决分支冲突，再重新检查。当前没有写入仓库。</p>
              <button type="button" className="oc-button" onClick={onReloadPlan}>重新检查</button>
            </div>
          ) : null}
          <details className="go-plan-more">
            <summary>操作详情</summary>
            <p>{actionTitle(plan.action, commitReadyCount)} · {plan.repo.name} {originBadge}</p>
            {plan.targets.filter(isCommitTarget).map(t => <p key={t.targetKey}>
              <code title={t.worktreePath}>{compactPathSuffix(t.worktreePath, 3)} · {t.headSha.slice(0, 7)}</code>
            </p>)}
            <dl>
              <dt>改动工作区文件</dt><dd>{plan.effects.touchesWorktree ? "是" : "否"}</dd>
              <dt>生成新提交</dt><dd>{plan.effects.createsCommit ? "是" : "否"}</dd>
              <dt>离开本机（上传远端）</dt><dd>{plan.effects.leavesMachine ? "是" : "否"}</dd>
              <dt>可撤销性</dt><dd>{plan.effects.reversible ? "可回退" : "不可撤销"}</dd>
            </dl>
            {mergeTarget && <p>合并策略 · {mergeTarget.strategy === "temp-integration-branch" ? "临时集成分支" : "merge --no-ff"}
              <br/><code>{mergeTarget.sourceSha.slice(0, 8)} → {mergeTarget.targetSha.slice(0, 8)}</code></p>}
            {pushTarget && <p>禁用 --force · 本地 <code>{pushTarget.localSha.slice(0, 8)}</code> · 远程{" "}
              <code>{pushTarget.beforeRemoteSha?.slice(0, 8) || "尚未创建"}</code></p>}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-faint tabular-nums">
            <span>
              基于快照 <code className="font-code">{plan.planId.slice(0, 12)}</code> · 生成于 {formatExactTime(plan.createdAt)}
            </span>
            <span>有效期至 {formatExactTime(plan.expiresAt)}</span>
          </div>
          </details>
        </div>

        <footer>
          <button type="button" data-plan-cancel className="oc-button" onClick={onCancel} title="取消（不执行）">取消</button>
          <button type="button" className={"oc-button " + (plan.action === "discard" ? "oc-button--danger" : "oc-button--primary")}
            disabled={!canConfirm} title={actionConfirmButtonLabel(plan.action, commitReadyCount, primaryTarget)}
            onClick={triggerExecute}>
            {plan.action === "commit" ? (plan.targets.length > 1 ? "分别提交到本地" : "提交到本地") :
              plan.action === "merge" ? (plan.requiresSecondConfirm ? "确认合并…" : "合并到本地") :
              plan.action === "push" ? "确认推送…" : "丢弃改动…"}
          </button>
        </footer>
      </section>

      <GitSecondaryConfirmModal
        open={Boolean(secondaryModal) && canConfirm}
        config={secondaryModal?.config ?? null}
        onCancel={() => setSecondaryModal(null)}
        onConfirm={() => { if (canConfirm && Date.now() < plan.expiresAt) secondaryModal?.onConfirmed(); }}
      />
    </>
  );
}
