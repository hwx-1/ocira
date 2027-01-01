"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  RefreshCw,
  Shield,
  ShieldAlert,
  Upload
} from "lucide-react";
import type {
  CollabStatusResult,
  GitFileChange,
  GitOperationError,
  GitOperationPlan,
  GitOperationReceipt,
  GitOperationTargetReceipt,
  GitWorktreeView
} from "@myagent/protocol-sdk";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { RemoteProject } from "@/lib/remote-client";
import {
  compactPath,
  executeRemotePreviewedCommit,
  extractRemoteGitError,
  formatRemoteFourPartError,
  remoteAccessReason,
  remoteFilterWorktrees,
  remoteIsProtected,
  remoteOrphanBranches,
  remoteOutcomeUnknown,
  remotePlanFingerprintOf,
  remoteSourceLabel,
  type RemoteGitCollabAdapter,
  type RemoteWorktreeFilter
} from "./remote-git-collab-model";
import { RemoteGitDiffSheet } from "./RemoteGitDiffSheet";
import { RemoteGitPlanCard } from "./RemoteGitPlanCard";
import { RemoteGitResultBanner } from "./RemoteGitResultBanner";

interface RemoteGitCollabSectionProps {
  hostName: string;
  peerOnline: boolean;
  projects: RemoteProject[];
  selectedProjectPath: string;
  onSelectProjectPath: (path: string) => void;
  /** 本机桌面端是否声明 remote.git.write.v1（默认 false = 只读） */
  remoteAllowGitWrite: boolean;
  onPermissionDowngraded?: () => void;
  adapter: RemoteGitCollabAdapter | null;
  refreshSignal?: number;
  /** 可选测试初始状态 */
  initialStatus?: CollabStatusResult | null;
  initialPlan?: GitOperationPlan | null;
  initialReceipt?: GitOperationReceipt | null;
  initialError?: GitOperationError | null;
  onSummaryChange?: (summary: { conflicts: number; inaccessible: number }) => void;
}

type SubScreen =
  | { kind: "overview" }
  | { kind: "diff"; worktreePath: string; branch: string | null }
  | { kind: "plan"; plan: GitOperationPlan | null; loading: boolean; error: GitOperationError | null; staleError: GitOperationError | null; reload?: () => void }
  | { kind: "result"; executing: boolean; receipt: GitOperationReceipt };

const FILTERS: ReadonlyArray<{ id: RemoteWorktreeFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "dirty", label: "有改动" },
  { id: "unpushed", label: "未推送" },
  { id: "conflict", label: "冲突中" },
  { id: "inaccessible", label: "不可访问" }
];

/**
 * Web 远控页（/remote）的 Git 协同管理中心（适配手机竖屏 360–430px 与窄容器 max-w-2xl）。
 * 默认只读扫描；未开启 remoteAllowGitWrite 或主机离线时彻底禁用/隐藏写操作；远程永不提供「丢弃改动」。
 */
export function RemoteGitCollabSection({
  hostName,
  peerOnline,
  projects,
  selectedProjectPath,
  onSelectProjectPath,
  remoteAllowGitWrite,
  onPermissionDowngraded,
  adapter,
  refreshSignal = 0,
  initialStatus,
  initialPlan,
  initialReceipt,
  initialError,
  onSummaryChange
}: RemoteGitCollabSectionProps) {
  const [status, setStatus] = useState<CollabStatusResult | null>(initialStatus ?? null);
  const [crossCloneHint, setCrossCloneHint] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(!initialStatus && !initialError && Boolean(selectedProjectPath && peerOnline));
  const [loadError, setLoadError] = useState<GitOperationError | null>(initialError ?? null);
  const [filter, setFilter] = useState<RemoteWorktreeFilter>("all");
  const [screen, setScreen] = useState<SubScreen>(() => {
    if (initialReceipt) return { kind: "result", executing: false, receipt: initialReceipt };
    if (initialPlan) return { kind: "plan", plan: initialPlan, loading: false, error: null, staleError: null };
    return { kind: "overview" };
  });

  // Diff 视图状态
  const [diffFiles, setDiffFiles] = useState<GitFileChange[]>([]);
  const [diffFilesLoading, setDiffFilesLoading] = useState(false);
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);
  const [diffText, setDiffText] = useState("");
  const [diffLoading, setDiffLoading] = useState(false);
  const [reconciling, setReconciling] = useState(false);

  const loadStatus = useCallback(
    async (manual = false) => {
      if (!adapter || !peerOnline || !selectedProjectPath) return;
      setLoading(true);
      setLoadError(null);
      try {
        const [nextStatus, branchesRes] = await Promise.all([
          adapter.getStatus(selectedProjectPath, manual ? String(Date.now()) : undefined),
          adapter.getBranches(selectedProjectPath).catch(() => null)
        ]);
        setStatus(nextStatus);
        setCrossCloneHint(branchesRes?.crossCloneHint);
        onSummaryChange?.({
          conflicts: nextStatus.summary.conflicts,
          inaccessible: nextStatus.summary.inaccessible
        });
      } catch (err) {
        setLoadError(extractRemoteGitError(err));
      } finally {
        setLoading(false);
      }
    },
    [adapter, peerOnline, selectedProjectPath, onSummaryChange]
  );

  useEffect(() => {
    if (initialStatus !== undefined || initialError !== undefined) return;
    if (peerOnline && selectedProjectPath && adapter) {
      void loadStatus(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peerOnline, selectedProjectPath, adapter, refreshSignal]);

  // 执行中主机离线：立刻转入 uncertain 待核实态，重连后不自动重放（AC-29）
  useEffect(() => {
    if (!peerOnline) {
      setScreen((prev) =>
        prev.kind === "result" && prev.executing
          ? {
              kind: "result",
              executing: false,
              receipt: {
                ...prev.receipt,
                state: "uncertain",
                targets: prev.receipt.targets.map((t) =>
                  t.status === "not_run" ? { ...t, status: "uncertain", retryable: false } : t
                )
              }
            }
          : prev
      );
    }
  }, [peerOnline]);

  const openDiff = async (worktreePath: string, branch: string | null) => {
    setScreen({ kind: "diff", worktreePath, branch });
    setDiffFiles([]);
    setSelectedDiffPath(null);
    setDiffText("");
    if (!adapter || !peerOnline) return;
    setDiffFilesLoading(true);
    try {
      const res = await adapter.getChanges(worktreePath);
      setDiffFiles(res.files);
      if (res.files[0]) {
        setSelectedDiffPath(res.files[0].path);
        setDiffLoading(true);
        const text = await adapter.getFileDiff(worktreePath, res.files[0].path).catch(() => "");
        setDiffText(text);
        setDiffLoading(false);
      }
    } catch {
      setDiffFiles([]);
    } finally {
      setDiffFilesLoading(false);
    }
  };

  const selectDiffFile = async (worktreePath: string, path: string) => {
    setSelectedDiffPath(path);
    setDiffText("");
    if (!adapter || !peerOnline) return;
    setDiffLoading(true);
    try {
      setDiffText(await adapter.getFileDiff(worktreePath, path));
    } finally {
      setDiffLoading(false);
    }
  };

  const writeUnlocked = Boolean(peerOnline && remoteAllowGitWrite && status && !status.repo.isolated);

  const openCommitPlan = (targets?: GitWorktreeView[]) => {
    if (!adapter || !selectedProjectPath || !writeUnlocked) return;
    const list =
      targets ??
      (status?.worktrees ?? []).filter(
        (wt) => wt.access === "ok" && wt.counts.conflict === 0 && (wt.counts.staged + wt.counts.unstaged + wt.counts.untracked > 0)
      );
    const run = async () => {
      setScreen({ kind: "plan", plan: null, loading: true, error: null, staleError: null, reload: () => void run() });
      try {
        const plan = await adapter.createPlan({
          cwd: selectedProjectPath,
          intent: {
            action: "commit",
            targets: list.map((wt) => ({ worktreePath: wt.worktreePath, branch: wt.branch ?? undefined })),
            // 绑定候选未跟踪路径到快照，UI 仍严格默认不勾选未跟踪文件
            includeUntracked: true
          }
        });
        setScreen({ kind: "plan", plan, loading: false, error: null, staleError: null, reload: () => void run() });
      } catch (err) {
        setScreen({ kind: "plan", plan: null, loading: false, error: extractRemoteGitError(err), staleError: null, reload: () => void run() });
      }
    };
    void run();
  };

  const openMergePlan = (sourceBranch?: string, targetBranch?: string, allowTempIntegration = false) => {
    if (!adapter || !selectedProjectPath || !writeUnlocked || !status) return;
    const tgt = targetBranch ?? status.repo.protectedBranches[0] ?? status.branches[0]?.name;
    const src = sourceBranch ?? status.branches.find((b) => b.name !== tgt)?.name ?? status.branches[0]?.name;
    if (!src || !tgt) return;
    const run = async () => {
      setScreen({ kind: "plan", plan: null, loading: true, error: null, staleError: null, reload: () => void run() });
      try {
        const plan = await adapter.createMergePlan({
          cwd: selectedProjectPath,
          sourceBranch: src,
          targetBranch: tgt,
          allowTempIntegration
        });
        setScreen({ kind: "plan", plan, loading: false, error: null, staleError: null, reload: () => void run() });
      } catch (err) {
        setScreen({ kind: "plan", plan: null, loading: false, error: extractRemoteGitError(err), staleError: null, reload: () => void run() });
      }
    };
    void run();
  };

  const openPushPlan = (branch?: string, remote = "origin", setUpstream = true) => {
    if (!adapter || !selectedProjectPath || !writeUnlocked || !status) return;
    const targetBranch = branch ?? status.branches.find((b) => (b.ahead ?? 0) > 0 || b.upstream === null)?.name ?? status.worktrees[0]?.branch;
    if (!targetBranch) return;
    const run = async () => {
      setScreen({ kind: "plan", plan: null, loading: true, error: null, staleError: null, reload: () => void run() });
      try {
        const plan = await adapter.createPushPlan({ cwd: selectedProjectPath, branch: targetBranch, remote, setUpstream });
        setScreen({ kind: "plan", plan, loading: false, error: null, staleError: null, reload: () => void run() });
      } catch (err) {
        setScreen({ kind: "plan", plan: null, loading: false, error: extractRemoteGitError(err), staleError: null, reload: () => void run() });
      }
    };
    void run();
  };

  const runRemoteWrite = async (plan: GitOperationPlan, executor: () => Promise<GitOperationReceipt>) => {
    const initial: GitOperationReceipt = {
      operationId: null,
      planId: plan.planId,
      action: plan.action,
      state: "executing",
      targets: plan.targets.map((t) => ({ targetKey: t.targetKey, status: "not_run", retryable: false })),
      startedAt: Date.now()
    };
    setScreen({ kind: "result", executing: true, receipt: initial });
    try {
      const receipt = await executor();
      setScreen({ kind: "result", executing: false, receipt });
      void loadStatus(false);
    } catch (err) {
      if (remoteOutcomeUnknown(err)) {
        setScreen({
          kind: "result",
          executing: false,
          receipt: {
            ...initial,
            state: "uncertain",
            targets: initial.targets.map((t) => ({ ...t, status: "uncertain", retryable: false })),
            finishedAt: Date.now()
          }
        });
        return;
      }
      const gErr = extractRemoteGitError(err);
      if (gErr.code === "REMOTE_WRITE_DISABLED") {
        onPermissionDowngraded?.();
      }
      if (
        gErr.code === "PLAN_STALE" ||
        gErr.code === "PLAN_EXPIRED" ||
        gErr.code === "APPROVAL_EXPIRED" ||
        gErr.code === "APPROVAL_SCOPE_MISMATCH"
      ) {
        setScreen({
          kind: "plan",
          plan,
          loading: false,
          error: null,
          staleError: gErr,
          reload: () => {
            if (plan.action === "commit") openCommitPlan();
            else if (plan.action === "merge") openMergePlan();
            else if (plan.action === "push") openPushPlan();
          }
        });
        return;
      }
      const nonRetryable =
        gErr.code === "REMOTE_WRITE_DISABLED" ||
        gErr.code === "APPROVAL_REQUIRED" ||
        gErr.code === "ISOLATED_REPO" ||
        gErr.code === "PROJECT_OUT_OF_SCOPE" ||
        gErr.code === "UNSUPPORTED_BY_SOURCE" ||
        gErr.code === "PUSH_UNCERTAIN";
      setScreen({
        kind: "result",
        executing: false,
        receipt: {
          ...initial,
          state: gErr.code === "PUSH_UNCERTAIN" ? "uncertain" : "failed",
          targets: initial.targets.map((t) => ({
            ...t,
            status: gErr.code === "PUSH_UNCERTAIN" ? "uncertain" : "failed",
            error: gErr,
            retryable: !nonRetryable
          })),
          finishedAt: Date.now()
        }
      });
    }
  };

  // 全屏钻取：差异查看
  if (screen.kind === "diff") {
    return (
      <RemoteGitDiffSheet
        worktreePath={screen.worktreePath}
        branch={screen.branch}
        files={diffFiles}
        loadingFiles={diffFilesLoading}
        selectedPath={selectedDiffPath}
        diffText={diffText}
        loadingDiff={diffLoading}
        onSelectPath={(path) => void selectDiffFile(screen.worktreePath, path)}
        onBack={() => setScreen({ kind: "overview" })}
      />
    );
  }

  // 全屏钻取：计划确认卡
  if (screen.kind === "plan") {
    return (
      <RemoteGitPlanCard
        hostName={hostName}
        plan={screen.plan}
        loading={screen.loading}
        peerOnline={peerOnline}
        remoteAllowGitWrite={remoteAllowGitWrite}
        planError={screen.error}
        staleError={screen.staleError}
        branches={status?.branches ?? []}
        onRecomputeMerge={(src, tgt, temp) => openMergePlan(src, tgt, temp)}
        onRecomputePush={(br, rem, up) => openPushPlan(br, rem, up)}
        onReloadPlan={() => screen.reload?.()}
        onBack={() => setScreen({ kind: "overview" })}
        onConfirmCommit={({ plan, targets, message, confirmToken }) => {
          if (!adapter || !selectedProjectPath) return;
          void runRemoteWrite(plan, () =>
            executeRemotePreviewedCommit(adapter, selectedProjectPath, {
              plan,
              targets,
              message,
              confirmToken
            })
          );
        }}
        onConfirmMerge={({ plan, targetKey, confirmToken }) => {
          if (!adapter) return;
          void runRemoteWrite(plan, () =>
            adapter.executeMerge({
              planId: plan.planId,
              planFingerprint: remotePlanFingerprintOf(plan),
              targetKey,
              confirmToken,
              origin: "remote"
            })
          );
        }}
        onConfirmPush={({ plan, targetKey, confirmToken }) => {
          if (!adapter) return;
          void runRemoteWrite(plan, () =>
            adapter.executePush({
              planId: plan.planId,
              planFingerprint: remotePlanFingerprintOf(plan),
              targetKey,
              confirmToken,
              origin: "remote"
            })
          );
        }}
      />
    );
  }

  // 全屏钻取：执行进度与独立回执
  if (screen.kind === "result") {
    return (
      <RemoteGitResultBanner
        executing={screen.executing}
        receipt={screen.receipt}
        peerOnline={peerOnline}
        reconciling={reconciling}
        onReconcile={
          screen.receipt.operationId && screen.receipt.action === "push"
            ? async () => {
                if (!adapter || !screen.receipt.operationId) return;
                setReconciling(true);
                try {
                  const next = await adapter.reconcile(screen.receipt.operationId);
                  setScreen({ kind: "result", executing: false, receipt: next });
                  void loadStatus(false);
                } catch (err) {
                  setLoadError(extractRemoteGitError(err));
                } finally {
                  setReconciling(false);
                }
              }
            : undefined
        }
        onRetryFailed={(failed: GitOperationTargetReceipt[]) => {
          if (screen.receipt.action === "commit") {
            const set = new Set(failed.map((f) => f.worktreePath).filter(Boolean));
            openCommitPlan((status?.worktrees ?? []).filter((wt) => set.has(wt.worktreePath)));
          } else if (screen.receipt.action === "merge") {
            openMergePlan(failed[0]?.branch);
          } else if (screen.receipt.action === "push") {
            openPushPlan(failed[0]?.branch);
          }
        }}
        onGoToPush={(branch) => openPushPlan(branch)}
        onDone={() => {
          setScreen({ kind: "overview" });
          void loadStatus(true);
        }}
      />
    );
  }

  const worktrees = status?.worktrees ?? [];
  const branches = status?.branches ?? [];
  const filteredWts = useMemo(() => remoteFilterWorktrees(worktrees, filter), [worktrees, filter]);
  const filteredOrphans = useMemo(() => remoteOrphanBranches(branches, filter), [branches, filter]);

  return (
    <div className="flex flex-col gap-3">
      {/* 仓库总览卡片 */}
      <Card>
        <CardHeader className="space-y-2 pb-3">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="text-sm">
              Git 协同 · 来自电脑 {hostName}
            </CardTitle>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-10 gap-1"
              disabled={!peerOnline || loading || !selectedProjectPath}
              onClick={() => void loadStatus(true)}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
              刷新
            </Button>
          </div>

          {projects.length > 0 && (
            <select
              aria-label="选择白名单项目仓库"
              className="h-10 w-full rounded-lg border border-input bg-background px-3 text-xs"
              value={selectedProjectPath}
              onChange={(e) => onSelectProjectPath(e.target.value)}
            >
              {projects.map((p) => (
                <option key={p.path} value={p.path}>
                  {p.name} · {compactPath(p.path, 2)}
                </option>
              ))}
            </select>
          )}
        </CardHeader>

        <CardContent className="space-y-3 text-xs">
          {!peerOnline && (
            <div role="alert" className="rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] p-2.5 text-[var(--warning-fg)]">
              桌面端离线，无法核实最新仓库状态；所有刷新与写操作已禁用。
            </div>
          )}

          {peerOnline && !remoteAllowGitWrite && (
            <div role="status" className="rounded-lg border border-border bg-surface p-2.5 text-foreground-secondary">
              当前为远程只读模式：桌面宿主未开放远程 Git 写能力（<code className="font-mono">remote.git.write.v1</code>），仅支持巡检状态与差异；提交、合并、推送与审批请在本机桌面端完成（远程始终不允许丢弃改动）。
            </div>
          )}

          {status?.repo.isolated && (
            <div role="status" className="flex items-start gap-2 rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] p-2.5 text-[var(--warning-fg)]">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>隔离环境，仅查看：该目录位于隔离环境，不会执行任何写入、合并或推送。</span>
            </div>
          )}

          {status && (
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground tabular-nums">
              <span>
                工作树 <strong className="text-foreground">{status.summary.worktrees}</strong>
                {status.summary.inaccessible > 0 && (
                  <span className="ml-1 text-[var(--danger-fg)]">({status.summary.inaccessible} 不可访问)</span>
                )}
              </span>
              <span>
                分支 <strong className="text-foreground">{status.summary.branches}</strong>
              </span>
              <span title="仅统计已跟踪未提交文件，不含未跟踪文件">
                待提交 <strong className="text-foreground">{status.summary.pendingTracked}</strong>
              </span>
              <span>
                未推送分支 <strong className="text-foreground">{status.summary.unpushedBranches}</strong>
              </span>
              <span className={status.summary.conflicts > 0 ? "font-medium text-[var(--danger-fg)]" : ""}>
                冲突 {status.summary.conflicts}
              </span>
            </div>
          )}

          {/* 快捷筛选 */}
          <div role="tablist" aria-label="工作树筛选" className="flex flex-wrap gap-1.5">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={filter === f.id}
                onClick={() => setFilter(f.id)}
                className={`min-h-10 rounded-lg border px-3 text-xs transition-colors ${
                  filter === f.id
                    ? "border-foreground bg-secondary font-medium text-foreground"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          {/* 三个独立写操作入口（仅当开启 remoteAllowGitWrite && 在线 && 非隔离时渲染；远程永无丢弃按钮） */}
          {writeUnlocked && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <Button type="button" variant="outline" className="min-h-10 gap-1.5" onClick={() => openCommitPlan()}>
                <GitCommitHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                统一提交…
              </Button>
              <Button type="button" variant="outline" className="min-h-10 gap-1.5" onClick={() => openMergePlan()}>
                <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />
                集成合并…
              </Button>
              <Button type="button" variant="outline" className="min-h-10 gap-1.5" onClick={() => openPushPlan()}>
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                远程推送…
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* 加载态 */}
      {loading && !status && (
        <Card>
          <CardContent className="space-y-2 py-4 text-xs text-muted-foreground" role="status">
            <div>正在扫描桌面端共享仓库与工作树…</div>
            <div className="h-14 rounded-lg bg-muted animate-pulse" />
            <div className="h-14 rounded-lg bg-muted animate-pulse" />
          </CardContent>
        </Card>
      )}

      {/* 错误态（含 PROJECT_OUT_OF_SCOPE 白名单拦截） */}
      {loadError && !status && (
        <Card>
          <CardContent className="pt-4 text-xs">
            {(() => {
              const four = formatRemoteFourPartError(loadError);
              return (
                <div role="alert" className="space-y-1 rounded-lg border border-[var(--danger-border)] bg-[var(--danger-bg)] p-3 text-[var(--danger-fg)]">
                  <div className="font-semibold">{four.what}</div>
                  <div>影响范围：{four.scope}</div>
                  <div>副作用状态：{four.sideEffect}</div>
                  <div>下一步：{four.nextStep}</div>
                </div>
              );
            })()}
          </CardContent>
        </Card>
      )}

      {/* 工作树列表 */}
      {status && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">工作树（{filteredWts.length}）</CardTitle>
          </CardHeader>
          <CardContent className="divide-y divide-border p-0">
            {filteredWts.length === 0 ? (
              <div className="space-y-2 p-4 text-center text-xs text-muted-foreground">
                <p>当前筛选条件下没有工作树。</p>
                {filter !== "all" && (
                  <Button type="button" size="sm" variant="outline" className="min-h-10" onClick={() => setFilter("all")}>
                    清除筛选
                  </Button>
                )}
              </div>
            ) : (
              filteredWts.map((wt) => {
                const inaccessible = wt.access !== "ok";
                const trackedDirty = wt.counts.staged + wt.counts.unstaged;
                const branchProtected = remoteIsProtected(wt.branch, status.repo.protectedBranches);
                return (
                  <div key={wt.worktreePath} className={`space-y-2 p-3 text-xs ${inaccessible ? "opacity-80" : ""}`}>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] font-medium">
                        <GitBranch className="h-3 w-3" aria-hidden="true" />
                        {wt.branch ?? "分离 HEAD"}
                      </span>
                      {branchProtected && (
                        <Badge variant="warning" className="gap-0.5 px-1.5 py-0 text-[10.5px]">
                          <Shield className="h-2.5 w-2.5" aria-hidden="true" />
                          受保护
                        </Badge>
                      )}
                      <Badge variant="secondary" className="px-1.5 py-0 text-[10.5px]">
                        {remoteSourceLabel(wt.source, wt.taskId)}
                      </Badge>
                    </div>

                    <div className="truncate font-mono text-[11px] text-muted-foreground" title={wt.worktreePath}>
                      {compactPath(wt.worktreePath, 3)}
                    </div>

                    {/* 五类状态分列展示 */}
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
                      {inaccessible ? (
                        <>
                          <Badge variant="destructive" className="gap-1">
                            <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                            无法访问
                          </Badge>
                          <span className="text-muted-foreground">{remoteAccessReason(wt)} · 已提交内容仍可从分支查看</span>
                        </>
                      ) : (
                        <>
                          {(wt.counts.conflict > 0 || wt.mergeInProgress) && (
                            <Badge variant="destructive">冲突 {wt.counts.conflict || 1}</Badge>
                          )}
                          {wt.counts.committed !== null && wt.counts.committed > 0 && (
                            <Badge variant="secondary">已提交 {wt.counts.committed}</Badge>
                          )}
                          {trackedDirty > 0 && (
                            <Badge variant="warning">
                              未提交 {trackedDirty}
                              {wt.counts.staged > 0 ? `（暂存 ${wt.counts.staged}）` : ""}
                            </Badge>
                          )}
                          {wt.counts.untracked > 0 && (
                            <span className="rounded-full border border-dashed border-border-strong px-2 py-0.5 text-[11px] text-muted-foreground">
                              未跟踪 {wt.counts.untracked}
                            </span>
                          )}
                          {wt.upstream === null ? (
                            <Badge variant="warning">未设上游</Badge>
                          ) : (
                            <>
                              {(wt.counts.unpushed ?? 0) > 0 && <Badge variant="success">领先远端 {wt.counts.unpushed}</Badge>}
                              {(wt.counts.behind ?? 0) > 0 && <Badge variant="warning">落后远端 {wt.counts.behind}</Badge>}
                            </>
                          )}
                          {trackedDirty === 0 && wt.counts.untracked === 0 && wt.counts.conflict === 0 && (
                            <Badge variant="secondary">干净</Badge>
                          )}
                        </>
                      )}
                    </div>

                    {/* 行动作（移动端 ≥40px 触控热区） */}
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {!inaccessible && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-10"
                          onClick={() => void openDiff(wt.worktreePath, wt.branch)}
                        >
                          查看差异
                        </Button>
                      )}
                      {writeUnlocked && !inaccessible && (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-10"
                            disabled={wt.busy || wt.counts.conflict > 0 || (trackedDirty === 0 && wt.counts.untracked === 0)}
                            onClick={() => openCommitPlan([wt])}
                          >
                            提交…
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-10"
                            disabled={wt.busy || !wt.branch || wt.counts.conflict > 0}
                            onClick={() => wt.branch && openMergePlan(wt.branch)}
                          >
                            合并…
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-10"
                            disabled={wt.busy || !wt.branch || wt.counts.conflict > 0}
                            onClick={() => wt.branch && openPushPlan(wt.branch)}
                          >
                            推送…
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </CardContent>
        </Card>
      )}

      {/* 无工作树的本地分支 */}
      {status && filteredOrphans.length > 0 && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">本地分支（无工作树 · {filteredOrphans.length}）</CardTitle>
          </CardHeader>
          <CardContent className="divide-y divide-border p-0">
            {filteredOrphans.map((branch) => (
              <div key={branch.name} className="space-y-1.5 p-3 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono font-medium">{branch.name}</span>
                  <span className="font-mono text-[11px] text-muted-foreground">{branch.sha.slice(0, 7)}</span>
                  <Badge variant="secondary" className="text-[10.5px]">无工作树 · 仅分支引用</Badge>
                  {branch.upstream === null ? (
                    <Badge variant="warning">未设上游</Badge>
                  ) : (branch.ahead ?? 0) > 0 ? (
                    <Badge variant="success">领先远端 {branch.ahead}</Badge>
                  ) : null}
                </div>
                {writeUnlocked && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    <Button type="button" size="sm" variant="outline" className="min-h-10" onClick={() => openMergePlan(branch.name)}>
                      合并…
                    </Button>
                    <Button type="button" size="sm" variant="outline" className="min-h-10" onClick={() => openPushPlan(branch.name)}>
                      推送…
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {crossCloneHint && (
        <div className="rounded-lg border border-border bg-surface px-3 py-2 text-[11px] text-muted-foreground">
          {crossCloneHint}
        </div>
      )}
    </div>
  );
}
