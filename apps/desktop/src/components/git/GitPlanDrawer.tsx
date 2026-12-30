import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  X
} from "lucide-react";
import type {
  GitBranchView,
  GitCommitTargetPlan,
  GitOperationError,
  GitOperationPlan,
  GitPlanFile
} from "@myagent/protocol-sdk";
import { ChoiceCheck, ChoiceField } from "../Controls";
import {
  actionConfirmButtonLabel,
  actionTitle,
  compactPathSuffix,
  formatExactTime,
  formatFourPartError,
  isCommitTarget,
  isDiscardTarget,
  isMergeTarget,
  isPushTarget,
  sourceLabel
} from "./git-collab-model";
import { GitSecondaryConfirmModal, type SecondaryConfirmConfig } from "./GitSecondaryConfirmModal";

export interface CommitExecutionRequest {
  plan: GitOperationPlan;
  targets: Array<{ targetKey: string; paths: string[] }>;
  message: string;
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
  onDraftCommitMessage?: (worktreePath: string) => Promise<string | null>;
  /** 点击重新加载最新状态并生成新确认卡（用于 PLAN_STALE / APPROVAL_EXPIRED） */
  onReloadPlan: () => void;
  onCancel: () => void;
  onExecuteCommit: (req: CommitExecutionRequest) => void;
  onExecuteMerge: (req: SingleTargetExecutionRequest) => void;
  onExecutePush: (req: SingleTargetExecutionRequest) => void;
  onExecuteDiscard: (req: SingleTargetExecutionRequest) => void;
}

const GROUP_META: ReadonlyArray<{ id: GitPlanFile["group"]; label: string; note?: string }> = [
  { id: "conflict", label: "冲突文件" },
  { id: "staged", label: "已暂存" },
  { id: "modified", label: "已修改未暂存" },
  { id: "untracked", label: "未跟踪文件", note: "默认不纳入提交" }
];

function ActionIcon({ action }: { action: GitOperationPlan["action"] }) {
  switch (action) {
    case "commit":
      return <GitCommitHorizontal size={15} className="shrink-0 text-fg" aria-hidden />;
    case "merge":
      return <GitMerge size={15} className="shrink-0 text-fg" aria-hidden />;
    case "push":
      return <Upload size={15} className="shrink-0 text-amber" aria-hidden />;
    case "discard":
      return <Trash2 size={15} className="shrink-0 text-red" aria-hidden />;
    default:
      return <GitBranch size={15} className="shrink-0 text-fg" aria-hidden />;
  }
}

/**
 * 统一 8 要素整合计划预览与审批确认卡（PRD §6.3 / UX §4.5）。
 * 提交 ≠ 合并 ≠ 推送 ≠ 丢弃；受保护分支/外部工作树/丢弃改动触发二次强确认弹窗。
 */
function buildInitialTargets(plan: GitOperationPlan | null): Set<string> {
  const next = new Set<string>();
  if (!plan) return next;
  for (const t of plan.targets) {
    if (!t.blockReason) next.add(t.targetKey);
  }
  return next;
}

function buildInitialFiles(plan: GitOperationPlan | null): Record<string, Set<string>> {
  const next: Record<string, Set<string>> = {};
  if (!plan) return next;
  for (const t of plan.targets) {
    if (isCommitTarget(t)) {
      const set = new Set<string>();
      for (const f of t.files) {
        // 未跟踪文件绝不默认纳入提交（PRD G1/Q1/AC-14）
        if (f.selected && f.group !== "untracked" && f.group !== "conflict") {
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
  onReloadPlan,
  onCancel,
  onExecuteCommit,
  onExecuteMerge,
  onExecutePush,
  onExecuteDiscard
}: GitPlanDrawerProps) {
  const [selectedTargets, setSelectedTargets] = useState<Set<string>>(() => buildInitialTargets(plan));
  const [selectedFiles, setSelectedFiles] = useState<Record<string, Set<string>>>(() => buildInitialFiles(plan));
  const [commitMessage, setCommitMessage] = useState(() => plan?.message ?? "");
  const [draftingMsg, setDraftingMsg] = useState(false);
  const [allowTempInteg, setAllowTempInteg] = useState(() =>
    Boolean(plan?.targets.some((t) => isMergeTarget(t) && t.strategy === "temp-integration-branch"))
  );
  const [tryConflictMerge, setTryConflictMerge] = useState(false);
  const [secondaryModal, setSecondaryModal] = useState<{
    config: SecondaryConfirmConfig;
    onConfirmed: () => void;
  } | null>(null);

  // 切换新计划时重置选择态（未跟踪默认不勾选，阻断项默认不勾选）
  useEffect(() => {
    if (!plan) return;
    setSelectedTargets(buildInitialTargets(plan));
    setSelectedFiles(buildInitialFiles(plan));
    setCommitMessage(plan.message ?? "");
    setAllowTempInteg(
      plan.targets.some((t) => isMergeTarget(t) && t.strategy === "temp-integration-branch")
    );
    setTryConflictMerge(false);
    setSecondaryModal(null);
  }, [plan]);

  const activeTargets = useMemo(() => {
    if (!plan) return [];
    return plan.targets.filter((t) => selectedTargets.has(t.targetKey));
  }, [plan, selectedTargets]);

  const primaryTarget = activeTargets[0] ?? plan?.targets[0];
  const isStale = Boolean(staleError);
  const expired = Boolean(plan && Date.now() > plan.expiresAt);
  const invalidCard = isStale || expired;

  if (loading) {
    return (
      <section className="flex flex-col items-center justify-center gap-2 rounded-xl border border-line bg-surface p-6 text-xs text-fg-muted">
        <Loader2 size={16} className="motion-safe:animate-spin" aria-hidden />
        <span>正在只读预检并生成操作计划（不会修改任何仓库状态）…</span>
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
          <button type="button" className="oc-button oc-button--compact px-3 text-xs" onClick={onCancel}>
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
  const externalCommitTargets = activeTargets.filter((t): t is GitCommitTargetPlan => isCommitTarget(t) && t.source === "external");
  const commitReadyCount =
    plan.action === "commit"
      ? activeTargets.filter((t) => isCommitTarget(t) && (selectedFiles[t.targetKey]?.size ?? 0) > 0).length
      : activeTargets.length;

  const commitMessageMissing = plan.action === "commit" && !commitMessage.trim();
  const hasBlockingError =
    blockedTargets.length > 0 &&
    (plan.targets.length === 1 || activeTargets.some((t) => Boolean(t.blockReason)) || activeTargets.length === 0);
  const mergeConflictRequiresExplicit = Boolean(mergeTarget?.wouldConflict && !tryConflictMerge);

  const canConfirm =
    connected &&
    !invalidCard &&
    !plan.repo.isolated &&
    !plan.needsClarification &&
    commitReadyCount > 0 &&
    !hasBlockingError &&
    !commitMessageMissing &&
    !mergeConflictRequiresExplicit;

  const toggleFile = (targetKey: string, path: string, checked: boolean) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev[targetKey] ?? []);
      if (checked) next.add(path);
      else next.delete(path);
      return { ...prev, [targetKey]: next };
    });
  };

  const triggerExecute = (explicitConflictTry = false) => {
    if (!connected || invalidCard) return;

    // 1. 提交
    if (plan.action === "commit") {
      const targetsPayload = activeTargets
        .filter(isCommitTarget)
        .map((t) => ({ targetKey: t.targetKey, paths: [...(selectedFiles[t.targetKey] ?? [])] }))
        .filter((t) => t.paths.length > 0);
      if (targetsPayload.length === 0 || !commitMessage.trim()) return;

      const needsSecondary = externalCommitTargets.length > 0 || plan.requiresSecondConfirm;
      const confirmToken = externalCommitTargets[0]?.secondConfirmToken ?? activeTargets[0]?.secondConfirmToken;
      const run = () =>
        onExecuteCommit({
          plan,
          targets: targetsPayload,
          message: commitMessage.trim(),
          confirmToken: needsSecondary ? confirmToken : undefined
        });

      if (needsSecondary && externalCommitTargets.length > 0) {
        setSecondaryModal({
          config: {
            tone: "warn",
            title: "确认代提交外部工具工作树",
            description:
              "以下工作树并非由 Orica 任务创建（如 Codex / DeepSeek Harness 外部工作树）。仅提交计划中已勾选的文件，不会合并或推送。",
            details: externalCommitTargets.map(
              (t) => `${t.branch} · ${compactPathSuffix(t.worktreePath, 3)}（${selectedFiles[t.targetKey]?.size ?? 0} 个文件）`
            ),
            acknowledgementLabel: "我已知晓并允许 Orica 提交上述外部工具工作树中的已选改动",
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

      if (mergeTarget.targetProtected || mergeTarget.requiresSecondConfirm || explicitConflictTry) {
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

      if (pushTarget.targetProtected || pushTarget.createsRemoteBranch || pushTarget.requiresSecondConfirm) {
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
        className="flex min-h-0 flex-col rounded-xl border border-line bg-surface text-xs text-fg"
      >
        {/* 要素 1 & 2：动作徽标、精确标题、仓库与发起来源 */}
        <div className="flex items-start justify-between gap-2 border-b border-line px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <ActionIcon action={plan.action} />
              <h3 className="m-0 text-[13px] font-semibold text-fg">
                {actionTitle(plan.action, activeTargets.length || plan.targets.length)}
              </h3>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-fg-muted">
              <span>
                仓库：<strong className="font-medium text-fg">{plan.repo.name}</strong>（
                <code className="font-code">{compactPathSuffix(plan.repo.primaryWorktree, 2)}</code>）
              </span>
              {originBadge && (
                <span className="rounded bg-amber-bg px-1.5 py-0.5 font-medium text-amber">{originBadge}</span>
              )}
              {externalCommitTargets.length > 0 && (
                <span className="inline-flex items-center gap-1 rounded bg-amber-bg px-1.5 py-0.5 text-amber">
                  <ExternalLink size={10} aria-hidden />
                  包含外部工具工作树
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            className="oc-button oc-button--icon oc-button--compact h-7 w-7"
            onClick={onCancel}
            aria-label="关闭计划确认卡"
            title="取消并返回（零副作用）"
          >
            <X size={13} aria-hidden />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-3">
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

          {/* 要素 5：预计副作用四宫格 */}
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4" aria-label="预计副作用">
            <div className="rounded-lg border border-line bg-subtle/40 px-2 py-1.5">
              <div className="text-[10.5px] text-fg-faint">改动工作区文件</div>
              <div className="mt-0.5 font-medium text-fg">{plan.effects.touchesWorktree ? "是" : "否"}</div>
            </div>
            <div className="rounded-lg border border-line bg-subtle/40 px-2 py-1.5">
              <div className="text-[10.5px] text-fg-faint">生成新提交</div>
              <div className="mt-0.5 font-medium text-fg">{plan.effects.createsCommit ? "是" : "否"}</div>
            </div>
            <div
              className={`rounded-lg border px-2 py-1.5 ${
                plan.effects.leavesMachine ? "border-amber-border bg-amber-bg" : "border-line bg-subtle/40"
              }`}
            >
              <div className="text-[10.5px] text-fg-faint">离开本机（上传远端）</div>
              <div className={`mt-0.5 font-medium ${plan.effects.leavesMachine ? "text-amber" : "text-fg"}`}>
                {plan.effects.leavesMachine ? "是" : "否"}
              </div>
            </div>
            <div
              className={`rounded-lg border px-2 py-1.5 ${
                !plan.effects.reversible ? "border-red/35 bg-red-bg" : "border-line bg-subtle/40"
              }`}
            >
              <div className="text-[10.5px] text-fg-faint">可撤销性</div>
              <div className={`mt-0.5 font-medium ${!plan.effects.reversible ? "text-red" : "text-fg"}`}>
                {plan.effects.reversible ? "可回退" : "不可撤销"}
              </div>
            </div>
          </div>

          {/* 要素 3 & 4：本次将处理的对象、文件清单 / 合并范围 / 推送范围 */}
          {plan.action === "commit" && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-medium text-fg">
                  本次将提交的工作树（已选 {activeTargets.length} / {plan.targets.length}）
                </span>
                <span className="text-[11px] text-fg-faint">未跟踪文件默认不勾选</span>
              </div>

              <div className="divide-y divide-line rounded-lg border border-line">
                {plan.targets.filter(isCommitTarget).map((target) => {
                  const targetChecked = selectedTargets.has(target.targetKey);
                  const fileSet = selectedFiles[target.targetKey] ?? new Set<string>();
                  const blocked = Boolean(target.blockReason);
                  return (
                    <div key={target.targetKey} className="p-2.5">
                      <div className="flex items-start gap-2">
                        <ChoiceCheck
                          checked={targetChecked}
                          disabled={blocked || invalidCard}
                          onChange={(next) => {
                            setSelectedTargets((prev) => {
                              const copy = new Set(prev);
                              if (next) copy.add(target.targetKey);
                              else copy.delete(target.targetKey);
                              return copy;
                            });
                          }}
                          aria-label={`选择提交目标 ${target.branch}`}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-code text-xs font-medium text-fg">{target.branch}</span>
                            <span className="rounded bg-subtle px-1.5 py-0.5 text-[10.5px] text-fg-muted">
                              {sourceLabel(target.source)}
                            </span>
                            {target.requiresSecondConfirm && (
                              <span className="rounded bg-amber-bg px-1.5 py-0.5 text-[10.5px] text-amber">
                                需二次确认
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 truncate font-code text-[11px] text-fg-faint" title={target.worktreePath}>
                            {compactPathSuffix(target.worktreePath, 3)} · HEAD {target.headSha.slice(0, 7)}
                          </div>

                          {target.blockReason && (
                            <div role="alert" className="mt-1.5 rounded bg-red-bg px-2 py-1 text-[11px] text-red">
                              预检阻断：{target.blockReason.message}
                            </div>
                          )}

                          {/* 按四类分组展示文件清单 */}
                          <div className="mt-2 space-y-1.5">
                            {GROUP_META.map((grp) => {
                              const grpFiles = target.files.filter((f) => f.group === grp.id);
                              if (grpFiles.length === 0) return null;
                              return (
                                <div key={grp.id} className="rounded bg-subtle/40 px-2 py-1.5">
                                  <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-fg-muted">
                                    <span>
                                      {grp.label} ({grpFiles.length})
                                    </span>
                                    {grp.note && <span className="font-normal text-fg-faint">· {grp.note}</span>}
                                  </div>
                                  <ul className="m-0 space-y-1 pl-0 list-none">
                                    {grpFiles.map((file) => {
                                      const isConflict = file.group === "conflict";
                                      return (
                                        <li key={file.path} className="flex items-center gap-2 text-[11px]">
                                          <ChoiceCheck
                                            checked={fileSet.has(file.path)}
                                            disabled={!targetChecked || isConflict || blocked || invalidCard}
                                            onChange={(checked) => toggleFile(target.targetKey, file.path, checked)}
                                            aria-label={`选择文件 ${file.path}`}
                                          />
                                          <span className={`min-w-0 flex-1 truncate font-code ${isConflict ? "text-red" : "text-fg"}`}>
                                            {file.path}
                                          </span>
                                          {(file.additions !== undefined || file.deletions !== undefined) && (
                                            <span className="shrink-0 font-code text-[10.5px] tabular-nums">
                                              <span className="text-green">+{file.additions ?? 0}</span>{" "}
                                              <span className="text-red">-{file.deletions ?? 0}</span>
                                            </span>
                                          )}
                                        </li>
                                      );
                                    })}
                                  </ul>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* 提交信息编辑 */}
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label htmlFor="git-collab-commit-msg" className="font-medium text-fg">
                    提交信息（必填）
                  </label>
                  {onDraftCommitMessage && activeTargets[0] && isCommitTarget(activeTargets[0]) && (
                    <button
                      type="button"
                      className="oc-button oc-button--compact h-6 gap-1 px-2 text-[11px]"
                      disabled={!connected || draftingMsg || invalidCard}
                      onClick={async () => {
                        const wt = activeTargets[0];
                        if (!wt || !isCommitTarget(wt)) return;
                        setDraftingMsg(true);
                        try {
                          const drafted = await onDraftCommitMessage(wt.worktreePath);
                          if (drafted) setCommitMessage(drafted);
                        } finally {
                          setDraftingMsg(false);
                        }
                      }}
                    >
                      {draftingMsg ? <Loader2 size={11} className="motion-safe:animate-spin" /> : <Sparkles size={11} />}
                      AI 起草
                    </button>
                  )}
                </div>
                <textarea
                  id="git-collab-commit-msg"
                  rows={2}
                  disabled={invalidCard}
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  placeholder="请输入本次提交信息（仅提交已勾选工作树的已选文件）"
                  className="oc-field block w-full resize-y p-2 text-xs leading-5"
                />
                {commitMessageMissing && (
                  <p className="mt-1 text-[11px] text-amber">提交信息为空，无法执行提交。</p>
                )}
              </div>
            </div>
          )}

          {/* 合并计划详情 */}
          {plan.action === "merge" && mergeTarget && (
            <div className="space-y-2.5">
              {onRecomputeMergePlan && branches.length > 1 && (
                <div className="grid grid-cols-1 gap-2 rounded-lg border border-line bg-subtle/40 p-2.5 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-fg-muted">源分支（将被合入）</label>
                    <ChoiceField
                      aria-label="选择源分支"
                      className="oc-field h-7 w-full px-2 text-xs font-code"
                      value={mergeTarget.sourceBranch}
                      onChange={(src) => onRecomputeMergePlan(src, mergeTarget.targetBranch, allowTempInteg)}
                      options={branches.map((b) => [b.name, b.name] as const)}
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-fg-muted">目标分支（接收合并）</label>
                    <ChoiceField
                      aria-label="选择目标分支"
                      className="oc-field h-7 w-full px-2 text-xs font-code"
                      value={mergeTarget.targetBranch}
                      onChange={(tgt) => onRecomputeMergePlan(mergeTarget.sourceBranch, tgt, allowTempInteg)}
                      options={branches.map((b) => [b.name, `${b.name}${b.protected ? "（受保护）" : ""}`] as const)}
                    />
                  </div>
                </div>
              )}

              <div className="rounded-lg border border-line p-2.5">
                <div className="flex flex-wrap items-center gap-1.5 font-code text-xs font-medium">
                  <span>{mergeTarget.sourceBranch}</span>
                  <span className="text-fg-faint">({mergeTarget.sourceSha.slice(0, 7)})</span>
                  <span className="text-fg-muted">→</span>
                  <span>{mergeTarget.targetBranch}</span>
                  <span className="text-fg-faint">({mergeTarget.targetSha.slice(0, 7)})</span>
                  {mergeTarget.targetProtected && (
                    <span className="rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 font-sans text-[10.5px] text-amber">
                      受保护分支 · 需二次确认
                    </span>
                  )}
                </div>
                <div className="mt-1.5 text-[11.5px] text-fg-muted">
                  合并策略：
                  <code className="font-code text-fg">
                    {mergeTarget.strategy === "temp-integration-branch"
                      ? "临时集成分支（orica/integ/*）"
                      : "merge --no-ff（保留历史，不 rebase）"}
                  </code>{" "}
                  · 影响文件 {mergeTarget.changedFiles} 个 · 待合入提交 {mergeTarget.commits.length} 个
                </div>

                {mergeTarget.blockReason?.code === "NO_TARGET_WORKTREE" && onRecomputeMergePlan && (
                  <div className="mt-2 rounded-lg border border-amber-border bg-amber-bg p-2 text-[11.5px] text-amber">
                    <div>目标分支 {mergeTarget.targetBranch} 当前没有检出工作树。</div>
                    <label className="mt-1.5 flex cursor-pointer items-center gap-2 text-fg">
                      <ChoiceCheck
                        checked={allowTempInteg}
                        onChange={(checked) => {
                          setAllowTempInteg(checked);
                          onRecomputeMergePlan(mergeTarget.sourceBranch, mergeTarget.targetBranch, checked);
                        }}
                      />
                      <span>显式开启「使用临时集成分支」完成本次本地合并</span>
                    </label>
                  </div>
                )}

                {mergeTarget.commits.length > 0 && (
                  <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto rounded bg-subtle/40 p-2 pl-2 text-[11px] list-none">
                    {mergeTarget.commits.map((c) => (
                      <li key={c.sha} className="flex items-center gap-2">
                        <code className="shrink-0 font-code text-fg-faint">{c.sha.slice(0, 7)}</code>
                        <span className="min-w-0 truncate text-fg">{c.subject}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}

          {/* 推送计划详情 */}
          {plan.action === "push" && pushTarget && (
            <div className="space-y-2.5">
              {onRecomputePushPlan && branches.length > 1 && (
                <div className="grid grid-cols-1 gap-2 rounded-lg border border-line bg-subtle/40 p-2.5 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-fg-muted">待推送本地分支</label>
                    <ChoiceField
                      aria-label="选择待推送分支"
                      className="oc-field h-7 w-full px-2 text-xs font-code"
                      value={pushTarget.localBranch}
                      onChange={(br) => onRecomputePushPlan(br, pushTarget.remote, pushTarget.setUpstream)}
                      options={branches.map((b) => [b.name, b.name] as const)}
                    />
                  </div>
                  <div className="flex items-end">
                    <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-fg">
                      <ChoiceCheck
                        checked={pushTarget.setUpstream}
                        onChange={(checked) => onRecomputePushPlan(pushTarget.localBranch, pushTarget.remote, checked)}
                      />
                      <span>推送时设置上游跟踪（-u）</span>
                    </label>
                  </div>
                </div>
              )}

              <div className="rounded-lg border border-line p-2.5 space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5 font-code text-xs font-medium">
                  <span>{pushTarget.localBranch}</span>
                  <span className="text-fg-muted">→</span>
                  <span>
                    {pushTarget.remote}/{pushTarget.remoteBranch}
                  </span>
                  {pushTarget.createsRemoteBranch && (
                    <span className="rounded bg-amber-bg px-1.5 py-0.5 font-sans text-[10.5px] text-amber">
                      新建远端分支
                    </span>
                  )}
                  {pushTarget.targetProtected && (
                    <span className="rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 font-sans text-[10.5px] text-amber">
                      受保护分支 · 需二次确认
                    </span>
                  )}
                </div>
                <div className="text-[11.5px] text-fg-muted">
                  本地 HEAD <code className="font-code">{pushTarget.localSha.slice(0, 7)}</code> · 远端快照{" "}
                  <code className="font-code">{pushTarget.beforeRemoteSha ? pushTarget.beforeRemoteSha.slice(0, 7) : "（远端尚无此分支）"}</code>
                </div>
                <div className="rounded bg-subtle/50 px-2 py-1 text-[11px] text-fg-muted">
                  安全声明：不使用强制推送（<code className="font-code">--force</code> 与 <code className="font-code">+refspec</code> 已在服务端硬禁止），且不会自动合并或创建 PR。
                </div>
                {pushTarget.commits.length > 0 && (
                  <ul className="max-h-32 space-y-1 overflow-y-auto rounded bg-subtle/40 p-2 pl-2 text-[11px] list-none">
                    {pushTarget.commits.map((c) => (
                      <li key={c.sha} className="flex items-center gap-2">
                        <code className="shrink-0 font-code text-fg-faint">{c.sha.slice(0, 7)}</code>
                        <span className="min-w-0 truncate text-fg">{c.subject}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}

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
              <p className="mt-1.5 text-fg-muted">
                默认建议取消并先解决差异。若仍尝试合并，系统会在冲突处立即停止，不生成合并提交，不自动解决冲突，并可随时放弃合并恢复原状。
              </p>
              <label className="mt-1.5 flex cursor-pointer items-center gap-2 text-fg">
                <ChoiceCheck checked={tryConflictMerge} disabled={invalidCard} onChange={setTryConflictMerge} />
                <span>仍尝试合并（遇冲突即停止，不自动解决）</span>
              </label>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 rounded-lg border border-green/30 bg-green-bg px-2.5 py-1.5 text-[11.5px] text-green">
              <CheckCircle2 size={14} className="shrink-0" aria-hidden />
              <span>预检通过：未发现阻断或冲突，可执行本次计划。</span>
            </div>
          )}

          {/* 要素 7：审批绑定快照标识 */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-faint tabular-nums">
            <span>
              基于快照 <code className="font-code">{plan.planId.slice(0, 12)}</code> · 生成于 {formatExactTime(plan.createdAt)}
            </span>
            <span>有效期至 {formatExactTime(plan.expiresAt)}</span>
          </div>
        </div>

        {/* 要素 8：底部精确动词按钮与取消零副作用 */}
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-3 py-2.5">
          <button
            type="button"
            className="oc-button oc-button--compact min-h-[30px] px-3 text-xs"
            onClick={onCancel}
          >
            取消（不执行）
          </button>
          <button
            type="button"
            className={`oc-button oc-button--compact min-h-[30px] px-3 text-xs ${
              plan.action === "discard" ? "oc-button--danger" : "oc-button--primary"
            }`}
            disabled={!canConfirm}
            onClick={() => triggerExecute(tryConflictMerge)}
          >
            {mergeTarget?.wouldConflict && tryConflictMerge
              ? "仍尝试合并（遇冲突即停止）"
              : actionConfirmButtonLabel(plan.action, commitReadyCount, primaryTarget)}
          </button>
        </footer>
      </section>

      <GitSecondaryConfirmModal
        open={Boolean(secondaryModal)}
        config={secondaryModal?.config ?? null}
        onCancel={() => setSecondaryModal(null)}
        onConfirm={() => secondaryModal?.onConfirmed()}
      />
    </>
  );
}
