import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Copy,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  MessageSquare,
  MoreHorizontal,
  RefreshCw,
  Shield,
  Trash2,
  Upload
} from "lucide-react";
import type {
  CollabStatusResult,
  GitBranchView,
  GitOperationError,
  GitOperationPlan,
  GitOperationReceipt,
  GitOperationTargetReceipt,
  GitWorktreeView
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import { useRepoChanges, type ChangesSource } from "../../lib/useRepoChanges";
import type { ProjectInfo, TaskSummary } from "../../lib/workspace-types";
import { ChangesWorkspace } from "../changes/ChangesWorkspace";
import { GitConflictBanner } from "./GitConflictBanner";
import { GitExecutionProgress } from "./GitExecutionProgress";
import {
  canCommitWorktree,
  canMergeBranch,
  canPushBranchLike,
  compactPathSuffix,
  createDaemonGitCollabClient,
  extractGitCollabError,
  filterOrphanBranches,
  filterWorktrees,
  formatFourPartError,
  isProtectedBranch,
  localBranches,
  localBranchHasUnpushed,
  planFingerprintOf,
  remoteBranches,
  sourceLabel,
  worktreeHasUnpushed,
  worktreeTrackedDirtyCount,
  type CollabLoadPhase,
  type ExecutionPhase,
  type GitCollabClient,
  type WorktreeFilter
} from "./git-collab-model";
import {
  GitPlanDrawer,
  type CommitExecutionRequest,
  type SingleTargetExecutionRequest
} from "./GitPlanDrawer";
import { GitResultReport } from "./GitResultReport";
import { RepoOverviewHeader } from "./RepoOverviewHeader";
import { WorktreeBranchList } from "./WorktreeBranchList";

type NarrowSubView = "list" | "diff" | "plan";

type ActivePanelMode =
  | { kind: "diff" }
  | { kind: "plan"; plan: GitOperationPlan | null; loading: boolean; error: GitOperationError | null; staleError: GitOperationError | null; retryContext?: () => void }
  | { kind: "executing"; action: GitOperationPlan["action"]; phase: ExecutionPhase; receipt: GitOperationReceipt | null; targetLabels: Record<string, string> }
  | { kind: "report"; receipt: GitOperationReceipt; lastPlan: GitOperationPlan | null };

export interface GitCollabWorkspaceProps {
  connected: boolean;
  projects: ProjectInfo[];
  tasks: TaskSummary[];
  selectedTaskId: string | null;
  onFollowUp: (taskId: string, prompt: string) => Promise<void>;
  onOpenFile?: (absolutePath: string) => void;
  onSelectTask?: (taskId: string) => void;
  onExpand?: () => void;
  /** 右侧面板当前是否处于放大/最大化状态 */
  expanded?: boolean;
  defaultPath?: string;
  compact?: boolean;
  active?: boolean;
  reviewOnly?: boolean;
  /** 可选注入客户端（便于单测和模拟状态机验证） */
  client?: GitCollabClient;
  /** 可选初始状态快照（便于单测直接验证各类边界状态） */
  initialStatus?: CollabStatusResult | null;
  initialLoadPhase?: CollabLoadPhase;
  initialLoadError?: GitOperationError | null;
  initialPlan?: GitOperationPlan | null;
  initialReceipt?: GitOperationReceipt | null;
  initialCrossCloneHint?: string;
}

export function GitCollabWorkspace({
  connected,
  projects,
  tasks,
  selectedTaskId,
  onFollowUp,
  onOpenFile,
  onSelectTask,
  onExpand,
  expanded = false,
  defaultPath,
  compact = false,
  active = true,
  reviewOnly = false,
  client: injectedClient,
  initialStatus,
  initialLoadPhase,
  initialLoadError,
  initialPlan,
  initialReceipt,
  initialCrossCloneHint
}: GitCollabWorkspaceProps) {
  const client = useMemo(() => injectedClient ?? createDaemonGitCollabClient(), [injectedClient]);

  // 仓库选项（共享仓库根）
  const repoOptions = useMemo(() => {
    const list = projects.map((p) => ({ path: p.path, label: p.name }));
    if (defaultPath && !list.some((item) => item.path === defaultPath)) {
      list.push({
        path: defaultPath,
        label: defaultPath.split(/[\\/]/).filter(Boolean).at(-1) ?? defaultPath
      });
    }
    return list;
  }, [projects, defaultPath]);

  const selectedTask = tasks.find((t) => t.id === selectedTaskId);
  const [selectedRepoPath, setSelectedRepoPath] = useState(
    () => defaultPath || selectedTask?.workspacePath || repoOptions[0]?.path || ""
  );

  const effectiveRepoPath =
    (repoOptions.some((o) => o.path === selectedRepoPath) && selectedRepoPath) ||
    repoOptions[0]?.path ||
    "";

  const [loadPhase, setLoadPhase] = useState<CollabLoadPhase>(
    initialLoadPhase ?? (initialStatus ? "ready" : effectiveRepoPath ? "loading" : "idle")
  );
  const [refreshing, setRefreshing] = useState(false);
  const [status, setStatus] = useState<CollabStatusResult | null>(initialStatus ?? null);
  const [loadError, setLoadError] = useState<GitOperationError | null>(initialLoadError ?? null);
  const [crossCloneHint, setCrossCloneHint] = useState<string | undefined>(initialCrossCloneHint);

  const [filter, setFilter] = useState<WorktreeFilter>("all");
  const [selectedItemKey, setSelectedItemKey] = useState<string | null>(() =>
    initialStatus?.worktrees[0] ? `wt:${initialStatus.worktrees[0].worktreePath}` : null
  );
  const [checkedWorktrees, setCheckedWorktrees] = useState<Set<string>>(new Set());

  const [panelMode, setPanelMode] = useState<ActivePanelMode>(() => {
    if (initialReceipt) return { kind: "report", receipt: initialReceipt, lastPlan: initialPlan ?? null };
    if (initialPlan) return { kind: "plan", plan: initialPlan, loading: false, error: null, staleError: null };
    return { kind: "diff" };
  });

  // 三档响应式布局检测（≥840px 双栏，560-839px 上下主从，320-559px 单栏分段）
  const rootRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number>(compact ? 440 : 920);
  const [narrowView, setNarrowView] = useState<NarrowSubView>(
    initialPlan || initialReceipt ? "plan" : "list"
  );
  const [reconciling, setReconciling] = useState(false);
  const [abortingMerge, setAbortingMerge] = useState(false);
  const [noticeText, setNoticeText] = useState<string | null>(null);

  const refreshGenRef = useRef(0);

  useEffect(() => {
    const node = rootRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setWidth(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const layoutMode: "wide" | "medium" | "narrow" =
    width >= 840 ? "wide" : width >= 560 ? "medium" : "narrow";

  // 默认只读扫描：仅调用 collab.status / collab.branches，绝不触发任何写操作
  const loadCollabStatus = useCallback(
    async (isManualRefresh = false) => {
      if (!effectiveRepoPath || !connected) return;
      const gen = ++refreshGenRef.current;
      if (status) setRefreshing(true);
      else setLoadPhase("loading");
      setLoadError(null);
      try {
        const [nextStatus, branchesRes] = await Promise.all([
          client.getStatus(effectiveRepoPath, isManualRefresh ? String(Date.now()) : undefined),
          client.getBranches(effectiveRepoPath).catch(() => null)
        ]);
        if (refreshGenRef.current !== gen) return;
        setStatus(nextStatus);
        setCrossCloneHint(branchesRes?.crossCloneHint);
        setLoadPhase("ready");
        setSelectedItemKey((prev) => {
          if (
            prev &&
            (nextStatus.worktrees.some((wt) => `wt:${wt.worktreePath}` === prev) ||
              nextStatus.branches.some((b) => `branch:${b.name}` === prev))
          ) {
            return prev;
          }
          return nextStatus.worktrees[0] ? `wt:${nextStatus.worktrees[0].worktreePath}` : null;
        });
      } catch (err) {
        if (refreshGenRef.current !== gen) return;
        setLoadError(extractGitCollabError(err));
        if (!status) setLoadPhase("error");
      } finally {
        if (refreshGenRef.current === gen) setRefreshing(false);
      }
    },
    [effectiveRepoPath, connected, client, status]
  );

  // 初始与切仓自动只读扫描（当未由外部测试注入静态 initialStatus 时）
  useEffect(() => {
    if (initialStatus !== undefined || initialLoadPhase !== undefined) return;
    if (!effectiveRepoPath) {
      setStatus(null);
      setLoadPhase("idle");
      return;
    }
    if (active && connected) {
      void loadCollabStatus(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveRepoPath, active, connected]);

  // 订阅 git.changed / collab.changed（300ms 防抖）和 git.operation（实时进度更新）
  useEffect(() => {
    if (!connected || !effectiveRepoPath || injectedClient) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void loadCollabStatus(false), 300);
    };
    const off = daemonRpc.onEvent((event) => {
      if (event.type === "git.changed" || event.type === "collab.changed") {
        scheduleRefresh();
      } else if (event.type === "git.operation") {
        const opEvent = event as unknown as {
          operationId?: string;
          targetKey?: string;
          status?: GitOperationTargetReceipt["status"];
          state?: GitOperationReceipt["state"];
        };
        setPanelMode((prev) => {
          if (prev.kind !== "executing" || !prev.receipt) return prev;
          if (opEvent.operationId && prev.receipt.operationId && prev.receipt.operationId !== opEvent.operationId) {
            return prev;
          }
          const updatedTargets = prev.receipt.targets.map((t) =>
            opEvent.targetKey && t.targetKey === opEvent.targetKey && opEvent.status
              ? { ...t, status: opEvent.status }
              : t
          );
          return {
            ...prev,
            receipt: {
              ...prev.receipt,
              state: opEvent.state ?? prev.receipt.state,
              targets: updatedTargets
            }
          };
        });
      }
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [connected, effectiveRepoPath, injectedClient, loadCollabStatus]);

  // 断连保护：若执行期断线，立刻转入 uncertain 待核实态（AC-29）
  useEffect(() => {
    if (!connected) {
      setPanelMode((prev) =>
        prev.kind === "executing"
          ? {
              ...prev,
              phase: "uncertain",
              receipt: prev.receipt ? { ...prev.receipt, state: "uncertain" } : null
            }
          : prev
      );
    }
  }, [connected]);

  const worktrees = status?.worktrees ?? [];
  const allBranches = status?.branches ?? [];
  const localOnlyBranches = useMemo(() => localBranches(allBranches), [allBranches]);
  const remoteOnlyBranches = useMemo(() => remoteBranches(allBranches), [allBranches]);

  const defaultMergeTarget = useMemo(() => {
    const protectedList = status?.repo.protectedBranches ?? ["main", "master"];
    const preferred = localOnlyBranches.find((b) => protectedList.includes(b.name))?.name;
    return preferred ?? worktrees[0]?.branch ?? localOnlyBranches[0]?.name ?? null;
  }, [status?.repo.protectedBranches, localOnlyBranches, worktrees]);

  const filteredWorktrees = useMemo(() => filterWorktrees(worktrees, filter), [worktrees, filter]);
  const filteredOrphans = useMemo(
    () => filterOrphanBranches(localOnlyBranches, filter, defaultMergeTarget),
    [localOnlyBranches, filter, defaultMergeTarget]
  );

  const filterCounts = useMemo<Record<WorktreeFilter, number>>(() => ({
    all: worktrees.length + filterOrphanBranches(localOnlyBranches, "all", defaultMergeTarget).length,
    dirty: filterWorktrees(worktrees, "dirty").length,
    unpushed:
      filterWorktrees(worktrees, "unpushed").length +
      filterOrphanBranches(localOnlyBranches, "unpushed", defaultMergeTarget).length,
    conflict: filterWorktrees(worktrees, "conflict").length,
    inaccessible: filterWorktrees(worktrees, "inaccessible").length
  }), [worktrees, localOnlyBranches, defaultMergeTarget]);

  const selectedWorktree: GitWorktreeView | null = useMemo(() => {
    if (!selectedItemKey?.startsWith("wt:")) return null;
    const path = selectedItemKey.slice(3);
    return worktrees.find((wt) => wt.worktreePath === path) ?? null;
  }, [selectedItemKey, worktrees]);

  const selectedOrphanBranch: GitBranchView | null = useMemo(() => {
    if (!selectedItemKey?.startsWith("branch:")) return null;
    const name = selectedItemKey.slice(7);
    return localOnlyBranches.find((b) => b.name === name) ?? null;
  }, [selectedItemKey, localOnlyBranches]);

  // 复用 ChangesWorkspace 的控制器（仅针对可访问的工作树）
  const changesSource = useMemo<ChangesSource | null>(() => {
    if (!selectedWorktree || selectedWorktree.access !== "ok") return null;
    if (selectedWorktree.source === "orica_task" && selectedWorktree.taskId) {
      return {
        kind: "worktree",
        cwd: selectedWorktree.worktreePath,
        taskId: selectedWorktree.taskId,
        baseRef: selectedWorktree.baseRef
      };
    }
    return { kind: "local", cwd: selectedWorktree.worktreePath };
  }, [selectedWorktree]);

  const changesController = useRepoChanges(
    changesSource,
    active && connected && Boolean(changesSource) && !injectedClient
  );

  // 打开三类独立计划（仅调用只读 Plan RPC）
  const openCommitPlan = useCallback(
    async (explicitWorktrees?: GitWorktreeView[]) => {
      if (!effectiveRepoPath || !status || status.repo.isolated) return;
      const targets =
        explicitWorktrees ??
        (checkedWorktrees.size > 0
          ? worktrees.filter((wt) => checkedWorktrees.has(wt.worktreePath))
          : worktrees.filter(
              (wt) =>
                wt.access === "ok" &&
                wt.counts.conflict === 0 &&
                !wt.busy &&
                (wt.counts.staged + wt.counts.unstaged + wt.counts.untracked > 0)
            ));
      const run = async () => {
        setPanelMode({ kind: "plan", plan: null, loading: true, error: null, staleError: null, retryContext: () => void run() });
        setNarrowView("plan");
        try {
          const plan = await client.createPlan({
            cwd: effectiveRepoPath,
            intent: {
              action: "commit",
              targets: targets.map((wt) => ({ worktreePath: wt.worktreePath, branch: wt.branch ?? undefined })),
              includeUntracked: false
            }
          });
          setPanelMode({ kind: "plan", plan, loading: false, error: null, staleError: null, retryContext: () => void run() });
        } catch (err) {
          setPanelMode({
            kind: "plan",
            plan: null,
            loading: false,
            error: extractGitCollabError(err),
            staleError: null,
            retryContext: () => void run()
          });
        }
      };
      void run();
    },
    [effectiveRepoPath, status, checkedWorktrees, worktrees, client]
  );

  const openMergePlan = useCallback(
    async (sourceBranch?: string, targetBranch?: string, allowTempIntegration = false) => {
      if (!effectiveRepoPath || !status || status.repo.isolated) return;
      const tgt = targetBranch ?? defaultMergeTarget ?? localOnlyBranches[0]?.name;
      const src =
        sourceBranch ??
        localOnlyBranches.find((b) => b.name !== tgt)?.name ??
        localOnlyBranches[0]?.name;
      if (!src || !tgt) return;

      const run = async () => {
        setPanelMode({ kind: "plan", plan: null, loading: true, error: null, staleError: null, retryContext: () => void run() });
        setNarrowView("plan");
        try {
          const plan = await client.createMergePlan({
            cwd: effectiveRepoPath,
            sourceBranch: src,
            targetBranch: tgt,
            allowTempIntegration
          });
          setPanelMode({ kind: "plan", plan, loading: false, error: null, staleError: null, retryContext: () => void run() });
        } catch (err) {
          setPanelMode({
            kind: "plan",
            plan: null,
            loading: false,
            error: extractGitCollabError(err),
            staleError: null,
            retryContext: () => void run()
          });
        }
      };
      void run();
    },
    [effectiveRepoPath, status, defaultMergeTarget, localOnlyBranches, client]
  );

  const openPushPlan = useCallback(
    async (branch?: string, remote = "origin", setUpstream = true) => {
      if (!effectiveRepoPath || !status || status.repo.isolated) return;
      const targetBranch =
        branch ??
        localOnlyBranches.find((b) => localBranchHasUnpushed(b, defaultMergeTarget))?.name ??
        worktrees[0]?.branch ??
        undefined;
      if (!targetBranch) return;

      const run = async () => {
        setPanelMode({ kind: "plan", plan: null, loading: true, error: null, staleError: null, retryContext: () => void run() });
        setNarrowView("plan");
        try {
          const plan = await client.createPushPlan({
            cwd: effectiveRepoPath,
            branch: targetBranch,
            remote,
            setUpstream
          });
          setPanelMode({ kind: "plan", plan, loading: false, error: null, staleError: null, retryContext: () => void run() });
        } catch (err) {
          setPanelMode({
            kind: "plan",
            plan: null,
            loading: false,
            error: extractGitCollabError(err),
            staleError: null,
            retryContext: () => void run()
          });
        }
      };
      void run();
    },
    [effectiveRepoPath, status, localOnlyBranches, defaultMergeTarget, worktrees, client]
  );

  const openDiscardPlan = useCallback(
    async (worktree: GitWorktreeView) => {
      if (!effectiveRepoPath || !status || status.repo.isolated || worktree.access !== "ok") return;
      const run = async () => {
        setPanelMode({ kind: "plan", plan: null, loading: true, error: null, staleError: null, retryContext: () => void run() });
        setNarrowView("plan");
        try {
          const plan = await client.createDiscardPlan({
            cwd: effectiveRepoPath,
            worktreePath: worktree.worktreePath
          });
          setPanelMode({ kind: "plan", plan, loading: false, error: null, staleError: null, retryContext: () => void run() });
        } catch (err) {
          setPanelMode({
            kind: "plan",
            plan: null,
            loading: false,
            error: extractGitCollabError(err),
            staleError: null,
            retryContext: () => void run()
          });
        }
      };
      void run();
    },
    [effectiveRepoPath, status, client]
  );

  // 执行阶段统一包装（仅在用户确认后触发）
  const runExecution = useCallback(
    async (
      plan: GitOperationPlan,
      targetLabels: Record<string, string>,
      executor: () => Promise<GitOperationReceipt>
    ) => {
      const initialReceipt: GitOperationReceipt = {
        operationId: null,
        planId: plan.planId,
        action: plan.action,
        state: "executing",
        targets: plan.targets.map((t) => ({
          targetKey: t.targetKey,
          status: "not_run",
          retryable: false
        })),
        startedAt: Date.now()
      };
      setPanelMode({
        kind: "executing",
        action: plan.action,
        phase: "validating",
        receipt: initialReceipt,
        targetLabels
      });
      setNarrowView("plan");

      try {
        const receipt = await executor();
        if (receipt.state === "uncertain") {
          setPanelMode({
            kind: "executing",
            action: plan.action,
            phase: "uncertain",
            receipt,
            targetLabels
          });
          return;
        }
        setPanelMode({ kind: "report", receipt, lastPlan: plan });
        setCheckedWorktrees(new Set());
        void loadCollabStatus(false);
      } catch (err) {
        const collabErr = extractGitCollabError(err);
        if (
          collabErr.code === "PLAN_STALE" ||
          collabErr.code === "PLAN_EXPIRED" ||
          collabErr.code === "APPROVAL_EXPIRED" ||
          collabErr.code === "APPROVAL_SCOPE_MISMATCH"
        ) {
          setPanelMode({
            kind: "plan",
            plan,
            loading: false,
            error: null,
            staleError: collabErr,
            retryContext: () => {
              if (plan.action === "commit") void openCommitPlan();
              else if (plan.action === "merge") void openMergePlan();
              else if (plan.action === "push") void openPushPlan();
            }
          });
          return;
        }
        const failedReceipt: GitOperationReceipt = {
          operationId: null,
          planId: plan.planId,
          action: plan.action,
          state: collabErr.code === "PUSH_UNCERTAIN" ? "uncertain" : "failed",
          targets: plan.targets.map((t) => ({
            targetKey: t.targetKey,
            status: collabErr.code === "PUSH_UNCERTAIN" ? "uncertain" : "failed",
            error: collabErr,
            retryable: collabErr.code !== "ISOLATED_REPO" && collabErr.code !== "REMOTE_WRITE_DISABLED"
          })),
          startedAt: Date.now(),
          finishedAt: Date.now()
        };
        setPanelMode({ kind: "report", receipt: failedReceipt, lastPlan: plan });
      }
    },
    [loadCollabStatus, openCommitPlan, openMergePlan, openPushPlan]
  );

  const handleExecuteCommit = (req: CommitExecutionRequest) => {
    const labels: Record<string, string> = {};
    for (const t of req.plan.targets) {
      if ("branch" in t && typeof t.branch === "string") labels[t.targetKey] = t.branch;
    }
    const keys = new Set(req.targets.map((t) => t.targetKey));
    void runExecution(req.plan, labels, () =>
      client.executeCommit({
        planId: req.plan.planId,
        planFingerprint: planFingerprintOf(req.plan, keys),
        targets: req.targets,
        message: req.message,
        confirmToken: req.confirmToken,
        origin: "desktop"
      })
    );
  };

  const handleExecuteMerge = (req: SingleTargetExecutionRequest) => {
    const labels: Record<string, string> = {};
    for (const t of req.plan.targets) {
      if ("sourceBranch" in t) labels[t.targetKey] = `${t.sourceBranch} → ${t.targetBranch}`;
    }
    void runExecution(req.plan, labels, () =>
      client.executeMerge({
        planId: req.plan.planId,
        planFingerprint: planFingerprintOf(req.plan, new Set([req.targetKey])),
        targetKey: req.targetKey,
        confirmToken: req.confirmToken,
        origin: "desktop"
      })
    );
  };

  const handleExecutePush = (req: SingleTargetExecutionRequest) => {
    const labels: Record<string, string> = {};
    for (const t of req.plan.targets) {
      if ("localBranch" in t) labels[t.targetKey] = `${t.localBranch} → ${t.remote}/${t.remoteBranch}`;
    }
    void runExecution(req.plan, labels, () =>
      client.executePush({
        planId: req.plan.planId,
        planFingerprint: planFingerprintOf(req.plan, new Set([req.targetKey])),
        targetKey: req.targetKey,
        confirmToken: req.confirmToken,
        origin: "desktop"
      })
    );
  };

  const handleExecuteDiscard = (req: SingleTargetExecutionRequest) => {
    const labels: Record<string, string> = {};
    for (const t of req.plan.targets) {
      if ("branch" in t && typeof t.branch === "string") labels[t.targetKey] = t.branch;
    }
    void runExecution(req.plan, labels, () =>
      client.executeDiscard({
        planId: req.plan.planId,
        planFingerprint: planFingerprintOf(req.plan, new Set([req.targetKey])),
        targetKey: req.targetKey,
        confirmToken: req.confirmToken,
        origin: "desktop"
      })
    );
  };

  const handleReconcile = async (operationId: string | null) => {
    if (!operationId || reconciling) return;
    setReconciling(true);
    try {
      const reconciled = await client.reconcile(operationId);
      setPanelMode({ kind: "report", receipt: reconciled, lastPlan: null });
      void loadCollabStatus(false);
    } catch (err) {
      setNoticeText(extractGitCollabError(err).message);
    } finally {
      setReconciling(false);
    }
  };

  const handleRetryFailed = (failedTargets: GitOperationTargetReceipt[], action: GitOperationPlan["action"]) => {
    if (action === "commit") {
      const failedPaths = new Set(failedTargets.map((t) => t.worktreePath).filter(Boolean));
      const matched = worktrees.filter((wt) => failedPaths.has(wt.worktreePath));
      void openCommitPlan(matched.length > 0 ? matched : undefined);
    } else if (action === "merge") {
      void openMergePlan(failedTargets[0]?.branch);
    } else if (action === "push") {
      void openPushPlan(failedTargets[0]?.branch);
    }
  };

  const handleForgetWorktree = async (worktreePath: string) => {
    if (!status) return;
    try {
      await client.forgetWorktree(status.repo.repoId, worktreePath);
      setNoticeText("已移除不可访问工作树登记（未删除任何本地分支）");
      void loadCollabStatus(true);
    } catch (err) {
      setNoticeText(extractGitCollabError(err).message);
    }
  };

  const hasAnyDirty = worktrees.some(
    (wt) => wt.access === "ok" && !wt.busy && wt.counts.conflict === 0 && (wt.counts.staged + wt.counts.unstaged + wt.counts.untracked > 0)
  );
  const hasAnyUnpushed =
    worktrees.some((wt) => worktreeHasUnpushed(wt)) ||
    localOnlyBranches.some((b) => localBranchHasUnpushed(b, defaultMergeTarget));
  const hasAnyMergeable = localOnlyBranches.length > 1;
  const [selectedMenuOpen, setSelectedMenuOpen] = useState(false);
  const selectedMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!selectedMenuOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (selectedMenuRef.current && !selectedMenuRef.current.contains(e.target as Node)) setSelectedMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelectedMenuOpen(false);
    };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("keydown", onKey);
    };
  }, [selectedMenuOpen]);

  useEffect(() => {
    setSelectedMenuOpen(false);
  }, [selectedItemKey]);

  // 空数据态：未添加任何项目
  if (repoOptions.length === 0 && !status) {
    return (
      <div ref={rootRef} className="flex h-full min-h-0 flex-col items-center justify-center gap-2 bg-surface px-6 text-center text-xs text-fg-muted">
        <FolderGit2 size={28} className="text-fg-faint" aria-hidden />
        <div className="text-sm font-medium text-fg">尚未添加项目</div>
        <p className="max-w-[260px] leading-5">请在左侧栏添加本地 Git 项目目录，即可自动发现同一仓库下的所有工作树与分支。</p>
      </div>
    );
  }

  // 右侧（或下钻）差异与计划区域
  const detailPane = (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
      {panelMode.kind === "plan" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3">
          <GitPlanDrawer
            plan={panelMode.plan}
            loading={panelMode.loading}
            connected={connected}
            planError={panelMode.error}
            staleError={panelMode.staleError}
            branches={localOnlyBranches}
            onRecomputeMergePlan={(src, tgt, temp) => void openMergePlan(src, tgt, temp)}
            onRecomputePushPlan={(br, rem, up) => void openPushPlan(br, rem, up)}
            onDraftCommitMessage={
              injectedClient
                ? undefined
                : async (cwd) => {
                    const res = await daemonRpc.request<{ message: string }>("git.commitMessage", { cwd });
                    return res.message;
                  }
            }
            onReloadPlan={() => {
              if (panelMode.retryContext) panelMode.retryContext();
              else void loadCollabStatus(true);
            }}
            onCancel={() => {
              setPanelMode({ kind: "diff" });
              setNarrowView("list");
            }}
            onExecuteCommit={handleExecuteCommit}
            onExecuteMerge={handleExecuteMerge}
            onExecutePush={handleExecutePush}
            onExecuteDiscard={handleExecuteDiscard}
          />
        </div>
      )}

      {panelMode.kind === "executing" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3">
          <GitExecutionProgress
            action={panelMode.action}
            phase={panelMode.phase}
            receipt={panelMode.receipt}
            targetLabels={panelMode.targetLabels}
            disconnected={!connected}
            reconciling={reconciling}
            onReconcile={() => void handleReconcile(panelMode.receipt?.operationId ?? null)}
          />
        </div>
      )}

      {panelMode.kind === "report" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3">
          <GitResultReport
            receipt={panelMode.receipt}
            reconciling={reconciling}
            onRetryFailed={(failed) => handleRetryFailed(failed, panelMode.receipt.action)}
            onReconcile={() => void handleReconcile(panelMode.receipt.operationId)}
            onGoToPush={(branchesToPush) => void openPushPlan(branchesToPush[0])}
            onGoToCreatePr={() => {
              setPanelMode({ kind: "diff" });
              setNarrowView("diff");
            }}
            onDone={() => {
              setPanelMode({ kind: "diff" });
              setNarrowView("list");
              void loadCollabStatus(true);
            }}
          />
        </div>
      )}

      {panelMode.kind === "diff" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* 若当前工作树存在冲突，顶部置顶四段式冲突提示 */}
          {selectedWorktree && (selectedWorktree.counts.conflict > 0 || selectedWorktree.mergeInProgress) && (
            <div className="shrink-0 border-b border-line p-2.5">
              <GitConflictBanner
                title={`工作树 ${selectedWorktree.branch ?? "HEAD"} 存在 ${selectedWorktree.counts.conflict || 1} 个冲突`}
                worktreePath={selectedWorktree.worktreePath}
                otherWorktreesCount={Math.max(0, worktrees.length - 1)}
                conflictPaths={
                  (changesController.changes?.files ?? [])
                    .filter((f) => f.status === "U" || f.status === "AA" || f.status === "UU" || f.status === "DD")
                    .map((f) => f.path)
                }
                onOpenFile={onOpenFile}
                onRecheck={() => void loadCollabStatus(true)}
                busy={abortingMerge}
                onAbortMerge={
                  selectedWorktree.mergeInProgress
                    ? async () => {
                        setAbortingMerge(true);
                        try {
                          await daemonRpc.request("git.mergeAbort", { cwd: selectedWorktree.worktreePath });
                          setNoticeText("已放弃合并并恢复原状");
                          await loadCollabStatus(true);
                        } catch (err) {
                          setNoticeText(extractGitCollabError(err).message);
                        } finally {
                          setAbortingMerge(false);
                        }
                      }
                    : undefined
                }
              />
            </div>
          )}

          {selectedOrphanBranch ? (
            <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <GitBranch size={15} className="text-fg-muted" aria-hidden />
                <span className="font-code text-sm font-semibold text-fg">{selectedOrphanBranch.name}</span>
                <span className="rounded bg-subtle px-1.5 py-0.5 text-[11px] text-fg-muted">
                  无工作树 · 只读分支提交视图
                </span>
              </div>
              <p className="leading-5 text-fg-muted">
                该本地分支当前没有关联工作树（可能外部编辑器已移除工作树目录）。已提交历史仍完整保留在当前共享仓库中（HEAD{" "}
                <code className="font-code text-fg">{selectedOrphanBranch.sha.slice(0, 12)}</code>），不支持「提交」或「丢弃」，但可发起本地合并或远程推送。
              </p>
              {!status?.repo.isolated && (() => {
                const mergeRule = canMergeBranch(selectedOrphanBranch, defaultMergeTarget, { repoIsolated: false });
                const pushRule = canPushBranchLike(
                  selectedOrphanBranch.name,
                  selectedOrphanBranch.ahead,
                  selectedOrphanBranch.upstream,
                  null,
                  { repoIsolated: false, accessOk: true }
                );
                return (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="oc-button oc-button--compact gap-1 px-3 text-xs"
                      disabled={!connected || !mergeRule.allowed}
                      title={mergeRule.reason ?? "生成本地合并计划（不推送）"}
                      onClick={() => void openMergePlan(selectedOrphanBranch.name)}
                    >
                      <GitMerge size={13} aria-hidden />
                      集成合并…
                    </button>
                    <button
                      type="button"
                      className="oc-button oc-button--compact gap-1 px-3 text-xs"
                      disabled={!connected || !pushRule.allowed}
                      title={pushRule.reason ?? "生成独立远程推送计划（禁用 --force）"}
                      onClick={() => void openPushPlan(selectedOrphanBranch.name)}
                    >
                      <Upload size={13} aria-hidden />
                      远程推送…
                    </button>
                  </div>
                );
              })()}
            </div>
          ) : selectedWorktree && selectedWorktree.access !== "ok" ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-xs text-fg-muted">
              <AlertTriangle size={24} className="text-red" aria-hidden />
              <div className="text-sm font-medium text-fg">当前工作树不可访问，无法读取未提交差异</div>
              <p className="max-w-[300px] leading-5">
                未提交改动仅存在于对应工作树目录中；已提交改动仍保留在分支 <code className="font-code">{selectedWorktree.branch ?? "—"}</code> 内。
              </p>
              <button
                type="button"
                className="oc-button oc-button--compact gap-1 px-3 text-xs"
                disabled={!connected}
                onClick={() => void loadCollabStatus(true)}
              >
                <RefreshCw size={12} aria-hidden />
                重试定位
              </button>
            </div>
          ) : changesSource && selectedWorktree ? (
            <>
              {/* 聚焦工作树顶部操作栏（把原本重复在每一行的操作收敛到当前选中的工作树） */}
              {(() => {
                const wt = selectedWorktree;
                const isolated = Boolean(status?.repo.isolated) || wt.isolated;
                const protectedList = status?.repo.protectedBranches ?? ["main", "master"];
                const branchProtected = isProtectedBranch(wt.branch, protectedList);
                const branchView = wt.branch ? localOnlyBranches.find((b) => b.name === wt.branch) : undefined;
                const trackedDirty = worktreeTrackedDirtyCount(wt);
                const commitRule = canCommitWorktree(wt, Boolean(status?.repo.isolated));
                const mergeRule = canMergeBranch(branchView, defaultMergeTarget, {
                  repoIsolated: isolated,
                  hasConflict: wt.counts.conflict > 0 || wt.mergeInProgress,
                  busy: wt.busy
                });
                const pushRule = canPushBranchLike(
                  wt.branch,
                  wt.counts.unpushed,
                  wt.upstream,
                  wt.counts.committed,
                  {
                    repoIsolated: isolated,
                    accessOk: wt.access === "ok",
                    busy: wt.busy,
                    hasConflict: wt.counts.conflict > 0 || wt.mergeInProgress
                  }
                );
                const canDiscard = !isolated && !wt.busy && (trackedDirty > 0 || wt.counts.untracked > 0);
                const branchLabel = wt.branch ?? `HEAD@${wt.headSha?.slice(0, 7) ?? "detached"}`;
                const hasActionableLocalWork =
                  trackedDirty > 0 || wt.counts.untracked > 0 || (wt.counts.committed ?? 0) > 0;
                return (
                  <div className="flex min-h-[40px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-sidebar/20 px-3 py-1.5 text-xs">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span
                        className="inline-flex min-w-0 max-w-[220px] items-center gap-1 font-code text-[12px] font-medium text-fg"
                        title={`${branchLabel}\n${wt.worktreePath}`}
                      >
                        <GitBranch size={12} className="shrink-0 text-fg-muted" aria-hidden />
                        <span className="truncate">{branchLabel}</span>
                      </span>
                      {branchProtected && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-amber-bg px-1.5 py-0.5 text-[10.5px] font-medium text-amber">
                          <Shield size={10} aria-hidden />
                          受保护
                        </span>
                      )}
                      {wt.source === "orica_task" && wt.taskId && onSelectTask ? (
                        <button
                          type="button"
                          className="inline-flex shrink-0 items-center gap-1 rounded bg-subtle px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-active hover:text-fg"
                          onClick={() => onSelectTask(wt.taskId!)}
                          title={wt.taskTitle ? `打开关联任务：${wt.taskTitle}` : "打开关联任务"}
                        >
                          <MessageSquare size={10} aria-hidden />
                          {sourceLabel(wt.source, wt.taskId)}
                        </button>
                      ) : (
                        <span
                          className="shrink-0 text-[11px] text-fg-muted"
                          title={wt.worktreePath}
                        >
                          {sourceLabel(wt.source, wt.taskId)}
                        </span>
                      )}
                      <span
                        className="hidden max-w-[180px] truncate font-code text-[11px] text-fg-faint xl:inline"
                        title={wt.worktreePath}
                      >
                        {compactPathSuffix(wt.worktreePath, 2)}
                      </span>
                      {wt.counts.committed !== null && wt.counts.committed > 0 && (
                        <span className="rounded bg-subtle px-1.5 py-0.5 text-[10.5px] text-fg-muted tabular-nums">
                          已提交 {wt.counts.committed}
                        </span>
                      )}
                      {(wt.counts.unpushed ?? 0) > 0 && (
                        <span className="rounded bg-green-bg px-1.5 py-0.5 text-[10.5px] font-medium text-green tabular-nums">
                          领先远端 {wt.counts.unpushed}
                        </span>
                      )}
                      {(wt.counts.behind ?? 0) > 0 && (
                        <span className="rounded bg-amber-bg px-1.5 py-0.5 text-[10.5px] text-amber tabular-nums">
                          落后远端 {wt.counts.behind}
                        </span>
                      )}
                      {wt.upstream === null && hasActionableLocalWork && (
                        <span className="rounded bg-amber-bg px-1.5 py-0.5 text-[10.5px] text-amber">
                          未设上游
                        </span>
                      )}
                    </div>

                    {!isolated && (
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          className={`oc-button oc-button--compact h-7 gap-1 px-2 text-[11.5px] ${
                            connected && commitRule.allowed ? "oc-button--primary" : "oc-button--subtle"
                          }`}
                          disabled={!connected || !commitRule.allowed}
                          title={commitRule.reason ?? "提交当前工作树改动（仅本地，不推送）"}
                          onClick={() => void openCommitPlan([wt])}
                        >
                          <GitCommitHorizontal size={12} aria-hidden />
                          提交…
                        </button>
                        <button
                          type="button"
                          className="oc-button oc-button--subtle oc-button--compact h-7 gap-1 px-2 text-[11.5px]"
                          disabled={!connected || !mergeRule.allowed || !wt.branch}
                          title={mergeRule.reason ?? "将当前分支合并到目标分支（仅本地，不推送）"}
                          onClick={() => wt.branch && void openMergePlan(wt.branch)}
                        >
                          <GitMerge size={12} aria-hidden />
                          合并…
                        </button>
                        <button
                          type="button"
                          className="oc-button oc-button--subtle oc-button--compact h-7 gap-1 px-2 text-[11.5px]"
                          disabled={!connected || !pushRule.allowed || !wt.branch}
                          title={pushRule.reason ?? "将当前分支推送到远端（禁用 --force）"}
                          onClick={() => wt.branch && void openPushPlan(wt.branch)}
                        >
                          <Upload size={12} aria-hidden />
                          推送…
                        </button>

                        <div ref={selectedMenuRef} className="relative">
                          <button
                            type="button"
                            className="oc-button oc-button--icon oc-button--compact h-7 w-7"
                            aria-label="当前工作树更多操作"
                            aria-expanded={selectedMenuOpen}
                            aria-haspopup="menu"
                            onClick={() => setSelectedMenuOpen((v) => !v)}
                          >
                            <MoreHorizontal size={13} aria-hidden />
                          </button>
                          {selectedMenuOpen && (
                            <div
                              role="menu"
                              className="oc-popover absolute right-0 top-8 z-30 min-w-[164px] p-1 text-xs shadow-lg"
                            >
                              {onOpenFile && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-fg hover:bg-hover"
                                  onClick={() => {
                                    setSelectedMenuOpen(false);
                                    onOpenFile(wt.worktreePath);
                                  }}
                                >
                                  <FolderOpen size={12} aria-hidden />
                                  在编辑器中打开
                                </button>
                              )}
                              {wt.taskId && onSelectTask && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-fg hover:bg-hover"
                                  onClick={() => {
                                    setSelectedMenuOpen(false);
                                    onSelectTask(wt.taskId!);
                                  }}
                                >
                                  <MessageSquare size={12} aria-hidden />
                                  打开关联任务
                                </button>
                              )}
                              {wt.branch && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-fg hover:bg-hover"
                                  onClick={() => {
                                    setSelectedMenuOpen(false);
                                    void navigator.clipboard?.writeText(wt.branch ?? "");
                                  }}
                                >
                                  <Copy size={12} aria-hidden />
                                  复制分支名
                                </button>
                              )}
                              <button
                                type="button"
                                role="menuitem"
                                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-fg hover:bg-hover"
                                onClick={() => {
                                  setSelectedMenuOpen(false);
                                  void navigator.clipboard?.writeText(wt.worktreePath);
                                }}
                              >
                                <Copy size={12} aria-hidden />
                                复制工作树路径
                              </button>
                              <div className="my-1 h-px bg-line" />
                              <button
                                type="button"
                                role="menuitem"
                                disabled={!connected || !canDiscard}
                                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-red hover:bg-red-bg disabled:opacity-40"
                                onClick={() => {
                                  setSelectedMenuOpen(false);
                                  void openDiscardPlan(wt);
                                }}
                              >
                                <Trash2 size={12} aria-hidden />
                                丢弃改动…
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}
              <div className="min-h-0 flex-1">
                <ChangesWorkspace
                  controller={changesController}
                  source={changesSource}
                  connected={connected}
                  tasks={tasks}
                  selectedTaskId={selectedTaskId}
                  reviewTaskId={selectedWorktree.taskId ?? null}
                  reviewOnly={reviewOnly || Boolean(status?.repo.isolated)}
                  hideWorkflow
                  hideBranchBadge
                  onFollowUp={onFollowUp}
                  onOpenFile={onOpenFile}
                  compact={layoutMode !== "wide"}
                  defaultShowWorkflow={false}
                  worktree={{
                    branch: selectedWorktree.branch,
                    baseRef: selectedWorktree.baseRef,
                    running: selectedWorktree.busy
                  }}
                />
              </div>
            </>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-xs text-fg-muted">
              <GitCommitHorizontal size={22} className="text-fg-faint" aria-hidden />
              <span>从左侧选择一个工作树或分支查看文件差异与提交历史。</span>
            </div>
          )}
        </div>
      )}
    </div>
  );

  // 左侧工作树与分支列表区域（含加载骨架、错误态、空仓库态）
  const listPane = (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
      {noticeText && (
        <div role="status" className="flex items-center justify-between gap-2 border-b border-line bg-subtle/60 px-3 py-1.5 text-[11.5px] text-fg-muted">
          <span>{noticeText}</span>
          <button type="button" className="text-fg hover:underline" onClick={() => setNoticeText(null)}>
            关闭
          </button>
        </div>
      )}

      {loadPhase === "loading" && !status ? (
        <div className="space-y-3 p-3" role="status" aria-live="polite">
          <div className="text-xs text-fg-muted">正在扫描共享仓库与工作树…</div>
          {[0, 1, 2].map((idx) => (
            <div key={idx} className="h-16 rounded-lg bg-subtle animate-pulse" />
          ))}
        </div>
      ) : loadError && !status ? (
        <div role="alert" className="p-4 text-xs leading-5">
          {(() => {
            if (loadError.code === "NOT_A_REPO") {
              return (
                <div className="space-y-1.5 text-center py-6">
                  <div className="text-sm font-medium text-fg">当前目录未初始化 Git 仓库</div>
                  <div className="font-code text-[11.5px] text-fg-faint">{effectiveRepoPath}</div>
                  <p className="text-fg-muted">请切换至已初始化 Git 的项目目录。</p>
                </div>
              );
            }
            const notice = formatFourPartError(loadError);
            return (
              <div className="rounded-lg border border-red/35 bg-red-bg/50 p-3 space-y-1">
                <div className="font-semibold text-red">{notice.what}</div>
                <div className="text-fg-muted">影响范围：{notice.scope}</div>
                <div className="text-fg-muted">副作用状态：{notice.sideEffect}</div>
                <div className="text-fg-muted">下一步：{notice.nextStep}</div>
                <div className="pt-2">
                  <button
                    type="button"
                    className="oc-button oc-button--compact gap-1 px-2.5 text-xs"
                    disabled={!connected}
                    onClick={() => void loadCollabStatus(true)}
                  >
                    <RefreshCw size={12} aria-hidden />
                    重试扫描
                  </button>
                </div>
              </div>
            );
          })()}
        </div>
      ) : (
        <WorktreeBranchList
          worktrees={filteredWorktrees}
          allBranches={localOnlyBranches}
          orphanBranches={filteredOrphans}
          remoteBranches={remoteOnlyBranches}
          defaultMergeTarget={defaultMergeTarget}
          protectedBranches={status?.repo.protectedBranches ?? ["main", "master"]}
          repoIsolated={Boolean(status?.repo.isolated)}
          connected={connected}
          filter={filter}
          onClearFilter={() => setFilter("all")}
          selectedKey={selectedItemKey}
          checkedWorktrees={checkedWorktrees}
          onToggleCheck={(wtPath, next) =>
            setCheckedWorktrees((prev) => {
              const copy = new Set(prev);
              if (next) copy.add(wtPath);
              else copy.delete(wtPath);
              return copy;
            })
          }
          onSelectWorktree={(wt) => {
            setSelectedItemKey(`wt:${wt.worktreePath}`);
            if (panelMode.kind === "diff") setNarrowView("diff");
          }}
          onSelectBranch={(br) => {
            setSelectedItemKey(`branch:${br.name}`);
            if (panelMode.kind === "diff") setNarrowView("diff");
          }}
          onOpenCommit={(wt) => void openCommitPlan([wt])}
          onOpenMerge={(br) => void openMergePlan(br)}
          onOpenPush={(br) => void openPushPlan(br)}
          onOpenDiscard={(wt) => void openDiscardPlan(wt)}
          onRetryAccess={() => void loadCollabStatus(true)}
          onForgetWorktree={(wtPath) => void handleForgetWorktree(wtPath)}
          onOpenTask={onSelectTask}
          onOpenInEditor={onOpenFile}
          crossCloneHint={crossCloneHint}
        />
      )}
    </div>
  );

  return (
    <div ref={rootRef} data-layout={layoutMode} className="flex h-full min-h-0 w-full flex-col bg-surface text-fg">
      <RepoOverviewHeader
        options={repoOptions}
        selectedRepoPath={effectiveRepoPath}
        onSelectRepo={(nextPath) => {
          setSelectedRepoPath(nextPath);
          setCheckedWorktrees(new Set());
          setPanelMode({ kind: "diff" });
          setNarrowView("list");
        }}
        status={status}
        connected={connected}
        loading={loadPhase === "loading" && !status}
        refreshing={refreshing}
        onRefresh={() => void loadCollabStatus(true)}
        onCancelRefresh={() => {
          refreshGenRef.current++;
          setRefreshing(false);
        }}
        onExpand={onExpand}
        expanded={expanded}
        filter={filter}
        onFilterChange={setFilter}
        filterCounts={filterCounts}
        localBranchCount={localOnlyBranches.length}
        selectedBatchCount={checkedWorktrees.size}
        onClearBatchSelection={() => setCheckedWorktrees(new Set())}
        hasAnyDirty={hasAnyDirty}
        hasAnyUnpushed={hasAnyUnpushed}
        hasAnyMergeable={hasAnyMergeable}
        onOpenCommitPlan={() => void openCommitPlan()}
        onOpenMergePlan={() => void openMergePlan()}
        onOpenPushPlan={() => void openPushPlan()}
        compact={layoutMode === "narrow"}
      />

      {/* 窄屏（320–559px）：三段单栏切换 */}
      {layoutMode === "narrow" && (
        <>
          <div role="tablist" aria-label="Git 协同视图切换" className="flex shrink-0 items-center gap-1 border-b border-line bg-sidebar/30 px-3 py-1.5">
            {([
              ["list", "工作树"],
              ["diff", "差异"],
              ["plan", "计划与结果"]
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={narrowView === id}
                onClick={() => setNarrowView(id)}
                className={`oc-button oc-button--compact min-h-[28px] px-2.5 text-[11.5px] ${
                  narrowView === id ? "bg-active font-medium text-fg" : "text-fg-muted"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {narrowView === "list" ? listPane : detailPane}
          </div>
        </>
      )}

      {/* 中等分屏（560–839px）：上下主从 */}
      {layoutMode === "medium" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex max-h-[44%] min-h-[160px] shrink-0 flex-col border-b border-line">
            {listPane}
          </div>
          {detailPane}
        </div>
      )}

      {/* 宽屏 / 最大化（≥840px）：左右双栏（左栏保持 Codex 紧凑比例） */}
      {layoutMode === "wide" && (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex w-[280px] min-w-[248px] max-w-[320px] shrink-0 flex-col border-r border-line">
            {listPane}
          </div>
          {detailPane}
        </div>
      )}
    </div>
  );
}
