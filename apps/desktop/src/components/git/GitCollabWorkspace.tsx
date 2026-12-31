import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, FolderGit2, RefreshCw } from "lucide-react";
import { useShell, type GitDestination } from "../../store/shell";
import { GitPlanOverlay, useGitApproval } from "./GitPlanOverlay";
import { GitDetailActions } from "./GitDetailActions";
import { RepoHistory } from "./RepoHistory";
import "../../styles/repository-overview.css";
import type {
  CollabStatusResult,
  GitBranchView,
  GitReviewRange,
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
  accessReasonLabel,
  canCommitWorktree,
  createDaemonGitCollabClient,
  executePreviewedCommit,
  extractGitCollabError,
  filterOrphanBranches,
  filterWorktrees,
  formatFourPartError,
  localBranches,
  outcomeUnknown,
  planFingerprintOf,
  remoteBranches,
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
import { WorktreeBranchList, type RepositoryTab } from "./WorktreeBranchList";

type SubView = "list" | "diff";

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
  destination?: GitDestination;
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
  destination,
  client: injectedClient,
  initialStatus,
  initialLoadPhase,
  initialLoadError,
  initialPlan,
  initialReceipt,
  initialCrossCloneHint
}: GitCollabWorkspaceProps) {
  const client = useMemo(() => injectedClient ?? createDaemonGitCollabClient(), [injectedClient]);

  const { request: requestApproval, prompt: approvalPrompt } = useGitApproval(active && connected && !reviewOnly, client);
  const fromReview = useRef(false);
  const lastCommit = useRef<CommitExecutionRequest | null>(null);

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
  const crossCloneHint = initialCrossCloneHint;

  const [filter, setFilter] = useState<WorktreeFilter>("all");
  const [selectedItemKey, setSelectedItemKey] = useState<string | null>(null);
  const [tab, setTab] = useState<RepositoryTab>("worktrees");
  const [history, setHistory] = useState(false);
  const [commit, setCommit] = useState<string>();
  const [showPr, setShowPr] = useState(false);
  const planGen = useRef(0);
  const executing = useRef(false);
  const pendingDestination = useRef<number | undefined>(undefined);
  const handledDestination = useRef<number | undefined>(undefined);
  const [checkedWorktrees, setCheckedWorktrees] = useState<Set<string>>(new Set());

  const [panelMode, setPanelMode] = useState<ActivePanelMode>(() => {
    if (initialReceipt) return { kind: "report", receipt: initialReceipt, lastPlan: initialPlan ?? null };
    if (initialPlan) return { kind: "plan", plan: initialPlan, loading: false, error: null, staleError: null };
    return { kind: "diff" };
  });

  // Measure the pane independently of the window and of the conversation.
  const rootRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number>(compact ? 440 : 920);
  const [page, setPage] = useState<SubView>("list");
  const [reconciling, setReconciling] = useState(false);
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
        // Status already carries local and remote branches. A second scan could
        // otherwise mix two different versions of the same repository.
        const nextStatus = await client.getStatus(effectiveRepoPath, isManualRefresh ? String(Date.now()) : undefined);
        if (refreshGenRef.current !== gen) return;
        setStatus(nextStatus);
        setLoadPhase("ready");
        setCheckedWorktrees(previous => new Set(nextStatus.worktrees.filter(wt =>
          previous.has(wt.worktreePath) && canCommitWorktree(wt, nextStatus.repo.isolated).allowed
        ).map(wt => wt.worktreePath)));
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
    if (active && connected) void loadCollabStatus(false);
    return () => { refreshGenRef.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveRepoPath, active, connected]);

  // 订阅 git.changed / collab.changed（300ms 防抖）和 git.operation（实时进度更新）
  useEffect(() => {
    if (!active || !connected || !effectiveRepoPath || injectedClient) return;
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
          if (!prev.receipt.operationId || prev.receipt.operationId !== opEvent.operationId) {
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
  }, [active, connected, effectiveRepoPath, injectedClient, loadCollabStatus]);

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
    return allBranches.find((b) => b.name === name) ?? null;
  }, [selectedItemKey, allBranches]);

  const pinnedRange = useMemo<GitReviewRange | undefined>(() => {
    if (commit) return { scope: "commit", headRef: commit };
    if (!selectedOrphanBranch) return;
    return { scope: "branch", headRef: selectedOrphanBranch.sha, baseRef: "HEAD" };
  }, [commit, selectedOrphanBranch?.sha]);
  const readOnly = reviewOnly || !connected || !status || status.repo.isolated || !!loadError;
  const changesSource = useMemo<ChangesSource | null>(() => {
    if (pinnedRange) return { kind: "local", cwd: effectiveRepoPath };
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
  }, [selectedWorktree, pinnedRange, effectiveRepoPath]);

  const changesController = useRepoChanges(
    changesSource,
    active && page === "diff" && connected && Boolean(changesSource) && !injectedClient, { startRange: pinnedRange }
  );

  // A plan is only a preview. Replacing/cancelling it invalidates pending RPCs;
  // never let a late response replace another repository or confirmation card.
  const preview = useCallback((create: () => Promise<GitOperationPlan>) => {
    if (readOnly || !effectiveRepoPath || executing.current) return;
    const run = async () => {
      const seq = ++planGen.current;
      const retryContext = () => void run();
      setPanelMode({ kind: "plan", plan: null, loading: true, error: null, staleError: null, retryContext });
      try {
        const plan = await create();
        if (seq === planGen.current) setPanelMode({ kind: "plan", plan, loading: false, error: null, staleError: null, retryContext });
      } catch (err) {
        if (seq === planGen.current) setPanelMode({ kind: "plan", plan: null, loading: false, error: extractGitCollabError(err), staleError: null, retryContext });
      }
    };
    void run();
  }, [readOnly, effectiveRepoPath]);
  const openCommitPlan = useCallback((explicit?: GitWorktreeView[]) => {
    const targets = explicit ?? worktrees.filter(wt => checkedWorktrees.has(wt.worktreePath));
    if (!targets.length || (!explicit && targets.length !== checkedWorktrees.size) ||
        targets.some(wt => !canCommitWorktree(wt, readOnly).allowed)) {
      setNoticeText("所选工作树已变化，请刷新后重新选择。");
      return;
    }
    preview(() => client.createPlan({ cwd: effectiveRepoPath, intent: {
      action: "commit", targets: targets.map(wt => ({ worktreePath: wt.worktreePath, branch: wt.branch ?? undefined })),
      // Bind candidate paths to the snapshot. The preview never preselects new files.
      includeUntracked: true
    } }));
  }, [worktrees, checkedWorktrees, client, readOnly, effectiveRepoPath, preview]);
  const openMergePlan = useCallback((sourceBranch?: string, targetBranch?: string, allowTempIntegration = false) => {
    const target = targetBranch ?? defaultMergeTarget;
    if (!sourceBranch || !target || sourceBranch === target) return;
    preview(() => client.createMergePlan({ cwd: effectiveRepoPath, sourceBranch, targetBranch: target, allowTempIntegration }));
  }, [client, defaultMergeTarget, effectiveRepoPath, preview]);
  const openPushPlan = useCallback((branch?: string, remote = "origin", setUpstream = true) => {
    if (!branch) return;
    preview(() => client.createPushPlan({ cwd: effectiveRepoPath, branch, remote, setUpstream }));
  }, [client, effectiveRepoPath, preview]);

  const returnToList = () => {
    if (executing.current) return;
    planGen.current++;
    setShowPr(false);
    setPanelMode({ kind: "diff" });
    setPage("list");
    setCommit(undefined);
    setSelectedItemKey(null);
  };
  const switchRepo = (path: string) => {
    if (executing.current || panelMode.kind === "executing") return;
    returnToList();
    refreshGenRef.current++;
    setSelectedRepoPath(path);
    setStatus(null);
    setLoadError(null);
    setNoticeText(null);
    setFilter("all");
    setCheckedWorktrees(new Set());
    setTab("worktrees");
    setHistory(false);
  };
  useEffect(() => {
    if (!active || !destination || destination.nonce === pendingDestination.current || panelMode.kind === "executing") return;
    pendingDestination.current = destination.nonce;
    lastCommit.current = null;
    fromReview.current = false;
    if (defaultPath && effectiveRepoPath !== defaultPath) switchRepo(defaultPath);
    else {
      returnToList(); setHistory(false); setTab("worktrees"); setCheckedWorktrees(new Set());
    }
  }, [destination, defaultPath, effectiveRepoPath, active, panelMode.kind]);

  useEffect(() => {
    if (!destination || destination.nonce === handledDestination.current || !active || !connected || !status || refreshing ||
        panelMode.kind !== "diff" || (defaultPath && defaultPath !== effectiveRepoPath)) return;
    handledDestination.current = destination.nonce;
    if (destination.action === "history") setHistory(true);
    if (destination.action === "commit") {
      const target = status.worktrees.find(wt => destination.cwd
        ? wt.worktreePath === destination.cwd
        : !!destination.taskId && wt.taskId === destination.taskId);
      if (target && canCommitWorktree(target, readOnly).allowed) {
        fromReview.current = true;
        openCommitPlan([target]);
      }
      else setNoticeText("当前工作树没有可提交的改动，或暂时无法写入。");
    }
  }, [destination, active, connected, status, defaultPath, effectiveRepoPath, refreshing, panelMode.kind, openCommitPlan, readOnly]);

  // 执行阶段统一包装（仅在用户确认后触发）
  const runExecution = useCallback(
    async (
      plan: GitOperationPlan,
      targetLabels: Record<string, string>,
      executor: (approvalId?: string) => Promise<GitOperationReceipt>
    ) => {
      if (executing.current || readOnly || panelMode.kind !== "plan" || panelMode.loading ||
          panelMode.staleError || panelMode.plan !== plan || Date.now() >= plan.expiresAt) return;
      executing.current = true;
      planGen.current++;
      const retryContext = panelMode.retryContext;
      const initialReceipt: GitOperationReceipt = {
        operationId: null,
        planId: plan.planId,
        action: plan.action,
        state: "executing",
        targets: plan.targets.filter(t => Object.hasOwn(targetLabels, t.targetKey)).map((t) => ({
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

      try {
        let receipt: GitOperationReceipt;
        try {
          receipt = await executor();
        } catch (error) {
          const result = extractGitCollabError(error);
          const id = result.detail?.approvalId;
          if (result.code !== "APPROVAL_REQUIRED" || !id || !id.startsWith("git_") ||
              (plan.action !== "push" && plan.action !== "merge")) throw error;
          if (!await requestApproval(plan, id)) {
            setPanelMode(panelMode);
            return;
          }
          receipt = await executor(id);
        }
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
        if (outcomeUnknown(err)) {
          setPanelMode({
            kind: "executing", action: plan.action, phase: "uncertain", targetLabels,
            receipt: { ...initialReceipt, state: "uncertain",
              targets: initialReceipt.targets.map(t => ({...t, status: "uncertain", retryable: false})) }
          });
          return;
        }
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
            retryContext
          });
          return;
        }
        const failedReceipt: GitOperationReceipt = {
          operationId: null,
          planId: plan.planId,
          action: plan.action,
          state: collabErr.code === "PUSH_UNCERTAIN" ? "uncertain" : "failed",
          targets: plan.targets.filter(t => Object.hasOwn(targetLabels, t.targetKey)).map((t) => ({
            targetKey: t.targetKey,
            branch: "branch" in t ? t.branch : "localBranch" in t ? t.localBranch : t.targetBranch,
            worktreePath: "worktreePath" in t ? t.worktreePath : undefined,
            status: collabErr.code === "PUSH_UNCERTAIN" ? "uncertain" : "failed",
            error: collabErr,
            retryable:
              collabErr.code !== "ISOLATED_REPO" &&
              collabErr.code !== "REMOTE_WRITE_DISABLED" &&
              collabErr.code !== "PROJECT_OUT_OF_SCOPE" &&
              collabErr.code !== "UNSUPPORTED_BY_SOURCE"
          })),
          startedAt: Date.now(),
          finishedAt: Date.now()
        };
        setPanelMode({ kind: "report", receipt: failedReceipt, lastPlan: plan });
      } finally {
        executing.current = false;
      }
    },
    [loadCollabStatus, readOnly, panelMode, requestApproval]
  );

  const handleExecuteCommit = (req: CommitExecutionRequest) => {
    const labels: Record<string, string> = {};
    lastCommit.current = req;
    const keys = new Set(req.targets.map((t) => t.targetKey));
    for (const t of req.plan.targets) {
      if (keys.has(t.targetKey) && "branch" in t) labels[t.targetKey] = t.branch;
    }
    void runExecution(req.plan, labels, () => executePreviewedCommit(client, effectiveRepoPath, req));
  };

  const handleExecuteMerge = (req: SingleTargetExecutionRequest) => {
    const labels: Record<string, string> = {};
    for (const t of req.plan.targets) {
      if ("sourceBranch" in t) labels[t.targetKey] = `${t.sourceBranch} → ${t.targetBranch}`;
    }
    void runExecution(req.plan, labels, approvalId =>
      client.executeMerge({
        approvalId,
        planId: req.plan.planId,
        planFingerprint: planFingerprintOf(req.plan),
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
    void runExecution(req.plan, labels, approvalId =>
      client.executePush({
        approvalId,
        planId: req.plan.planId,
        planFingerprint: planFingerprintOf(req.plan),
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
        planFingerprint: planFingerprintOf(req.plan),
        targetKey: req.targetKey,
        confirmToken: req.confirmToken,
        origin: "desktop"
      })
    );
  };

  const handleReconcile = async (operationId: string | null) => {
    if (!operationId || reconciling) return;
    const seq = ++planGen.current;
    setReconciling(true);
    try {
      const reconciled = await client.reconcile(operationId);
      if (seq !== planGen.current) return;
      setPanelMode({ kind: "report", receipt: reconciled, lastPlan: null });
      void loadCollabStatus(false);
    } catch (err) {
      if (seq === planGen.current) setNoticeText(extractGitCollabError(err).message);
    } finally {
      setReconciling(false);
    }
  };

  const handleRetryFailed = (failedTargets: GitOperationTargetReceipt[], action: GitOperationPlan["action"]) => {
    if (action === "commit") {
      const failedPaths = new Set(failedTargets.map((t) => t.worktreePath).filter(Boolean));
      const matched = worktrees.filter((wt) => failedPaths.has(wt.worktreePath));
      if (matched.length !== failedPaths.size || !matched.length) {
        setNoticeText("失败的工作树已变化，请返回列表刷新。");
        return;
      }
      openCommitPlan(matched);
    } else {
      const original = panelMode.kind === "report" ? panelMode.lastPlan?.targets.find(t => t.targetKey === failedTargets[0]?.targetKey) : undefined;
      if (action === "merge" && original && "sourceBranch" in original) {
        openMergePlan(original.sourceBranch, original.targetBranch, original.strategy === "temp-integration-branch");
      } else if (action === "push" && original && "localBranch" in original) {
        openPushPlan(original.localBranch, original.remote, original.setUpstream);
      } else setNoticeText("无法恢复原操作的目标，请回到工作树重新选择。");
    }
  };

  const visibleBranches = filter === "all" ? [...localOnlyBranches, ...remoteOnlyBranches] :
    localOnlyBranches.filter(branch => filteredOrphans.includes(branch) ||
      filteredWorktrees.some(wt => wt.branch === branch.name));
  const openTree = (wt: GitWorktreeView) => {
    setSelectedItemKey("wt:" + wt.worktreePath);
    setPage("diff");
  };
  const openBranch = (branch: GitBranchView) => {
    const wt = worktrees.find(item => item.branch === branch.name && item.access === "ok");
    if (wt) openTree(wt);
    else { setSelectedItemKey("branch:" + branch.name); setPage("diff"); }
  };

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

  const closePlan = () => {
    if (executing.current || (panelMode.kind === "executing" && panelMode.phase !== "uncertain")) return;
    planGen.current++;
    lastCommit.current = null;
    setPanelMode({ kind: "diff" });
    if (fromReview.current) {
      fromReview.current = false;
      useShell.getState().returnFromGit();
    }
  };
  const planOverlay = active && panelMode.kind !== "diff" && !approvalPrompt && (
    <GitPlanOverlay key={panelMode.kind === "plan" ? panelMode.plan?.planId ?? (panelMode.loading ? "pending" : "error") : panelMode.kind} close={closePlan}>
      {noticeText && panelMode.kind !== "plan" && <p role="status" className="go-report-note">{noticeText}</p>}
      {panelMode.kind === "plan" && (
        <GitPlanDrawer
            plan={panelMode.plan}
            loading={panelMode.loading}
            connected={!readOnly}
            approvalOnExecute
            initialPaths={fromReview.current ? destination?.paths : undefined}
            previousSelection={lastCommit.current?.targets}
            planError={panelMode.error}
            staleError={panelMode.staleError}
            branches={localOnlyBranches}
            onRecomputeMergePlan={(src, tgt, temp) => void openMergePlan(src, tgt, temp)}
            onRecomputePushPlan={(br, rem, up) => void openPushPlan(br, rem, up)}
            onDraftCommitMessage={
              injectedClient
                ? undefined
                : async (cwd, paths) => {
                    const res = await daemonRpc.request<{ message: string }>("git.commitMessage", { cwd, paths });
                    return res.message;
                  }
            }
            onReloadPlan={() => {
              if (panelMode.retryContext) panelMode.retryContext();
              else void loadCollabStatus(true);
            }}
            onCancel={closePlan}
            onExecuteCommit={handleExecuteCommit}
            onExecuteMerge={handleExecuteMerge}
            onExecutePush={handleExecutePush}
            onExecuteDiscard={handleExecuteDiscard}
        />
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
            onReconcile={panelMode.receipt?.operationId && panelMode.action === "push"
              ? () => void handleReconcile(panelMode.receipt?.operationId ?? null) : undefined}
          />
          {panelMode.phase === "uncertain" && <button type="button" className="oc-button mt-2" data-plan-cancel
            onClick={() => { closePlan(); void loadCollabStatus(true); }}>返回并刷新状态</button>}
        </div>
      )}

      {panelMode.kind === "report" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3">
          <GitResultReport
            receipt={panelMode.receipt}
            messages={panelMode.receipt.action === "commit" && lastCommit.current?.plan === panelMode.lastPlan
              ? Object.fromEntries(lastCommit.current.targets.map(t => [t.targetKey, t.message])) : undefined}
            onGoToMerge={defaultMergeTarget && panelMode.receipt.targets[0]?.branch !== defaultMergeTarget && !readOnly
              ? branch => openMergePlan(branch) : undefined}
            reconciling={reconciling}
            onRetryFailed={(failed) => handleRetryFailed(failed, panelMode.receipt.action)}
            onReconcile={
              panelMode.receipt.operationId && panelMode.receipt.action === "push"
                ? () => void handleReconcile(panelMode.receipt.operationId)
                : undefined
            }
            onGoToPush={readOnly ? undefined : (branchesToPush) => void openPushPlan(branchesToPush[0])}
            onGoToCreatePr={readOnly ? undefined : branch => {
              fromReview.current = false;
              const wt = worktrees.find(item => item.branch === branch && item.access === "ok" && !item.isolated);
              setPanelMode({ kind: "diff" });
              if (!wt) { returnToList(); setNoticeText("请在关联的工作树中打开拉取请求。"); return; }
              setShowPr(true);
              openTree(wt);
            }}
            onDone={() => {
              closePlan();
              void loadCollabStatus(true);
            }}
          />
        </div>
      )}
    </GitPlanOverlay>
  );

  const detailPane = (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
      {page === "diff" && (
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
                busy={refreshing}
              />
            </div>
          )}

          {!commit && (selectedWorktree || selectedOrphanBranch) && <GitDetailActions
            worktree={selectedWorktree}
            branch={selectedOrphanBranch ?? localOnlyBranches.find(b => b.name === selectedWorktree?.branch)}
            target={defaultMergeTarget}
            readOnly={readOnly || !!selectedWorktree?.stale}
            openTask={onSelectTask}
            commit={wt => openCommitPlan([wt])}
            merge={name => openMergePlan(name)}
            push={name => openPushPlan(name)}
            pullRequest={() => setShowPr(true)}
            notify={setNoticeText} />}
          {selectedWorktree && selectedWorktree.access !== "ok" ? <div className="go-empty">
            <AlertTriangle size={22} className="text-red" />
            <strong>当前工作树无法访问</strong>
            <span>{accessReasonLabel(selectedWorktree)}</span>
            <code>{selectedWorktree.worktreePath}</code>
            <button className="oc-button" disabled={!connected} onClick={() => void loadCollabStatus(true)}>重试定位</button>
          </div> : changesSource ? <div className="min-h-0 flex-1">
            <ChangesWorkspace controller={changesController} source={changesSource} connected={connected} tasks={tasks}
              selectedTaskId={selectedTaskId} reviewTaskId={selectedWorktree?.taskId ?? null}
              reviewOnly={readOnly || !!pinnedRange || !!selectedWorktree?.isolated || !!selectedWorktree?.stale ||
                !!selectedWorktree?.busy || !!selectedWorktree?.mergeInProgress}
              embedded pullRequest={showPr && selectedWorktree?.branch ? { branch: selectedWorktree.branch, close: () => setShowPr(false) } : undefined}
              onFollowUp={onFollowUp} onOpenFile={onOpenFile} compact={layoutMode !== "wide"}
              worktree={selectedWorktree ? { branch: selectedWorktree.branch, baseRef: selectedWorktree.baseRef, running: selectedWorktree.busy } : undefined}
            />
          </div> : <div className="go-empty">所选工作树或分支已变化，请返回列表重新选择。</div>}
        </div>
      )}
    </div>
  );

  const listPane = (
    <div className="go-list">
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
      ) : status && <>
        {!history && <WorktreeBranchList
          tab={tab} setTab={value => { setTab(value); setCheckedWorktrees(new Set()); }}
          totalTrees={worktrees.length} totalBranches={allBranches.length}
          worktrees={filteredWorktrees} branches={visibleBranches} defaultMergeTarget={defaultMergeTarget}
          protectedBranches={status.repo.protectedBranches} readOnly={readOnly}
          filter={filter} onClearFilter={() => setFilter("all")}
          checkedWorktrees={checkedWorktrees}
          onToggleCheck={(path, checked) => setCheckedWorktrees(prev => {
            const next = new Set(prev);
            if (checked) next.add(path); else next.delete(path);
            return next;
          })}
          onSelectWorktree={openTree} onSelectBranch={openBranch} onRetryAccess={() => void loadCollabStatus(true)}
          crossCloneHint={crossCloneHint}
        />}
        {(history || (tab === "worktrees" && filter === "all")) && !status.repo.isolated && !initialStatus &&
          <RepoHistory key={effectiveRepoPath} active={active && connected && page === "list"} cwd={effectiveRepoPath}
            updatedAt={status.checkedAt} expanded={history} expand={() => setHistory(true)}
            select={sha => { setSelectedItemKey(null); setCommit(sha); setPage("diff"); }} />}
      </>}
    </div>
  );

  const overview = page === "list";
  return (
    <div ref={rootRef} data-layout={layoutMode} className="go-root">
      {planOverlay}
      {approvalPrompt}
      {noticeText && panelMode.kind === "diff" && <div className="go-notice" role="status">{noticeText}
        <button className="oc-button" onClick={() => setNoticeText(null)}>关闭</button></div>}
      {loadError && status && <div role="alert" className="go-message" data-tone="warn">
        刷新失败，已暂停写操作。{loadError.message}<button className="oc-button" onClick={() => void loadCollabStatus(true)}>重试</button>
      </div>}
      {overview ? <div className="go-scroll"><div className="go-content">
        {history ? <button className="oc-button gap-2" onClick={() => setHistory(false)}><ArrowLeft size={15} />返回工作树</button> :
          <RepoOverviewHeader
            options={repoOptions} selectedRepoPath={effectiveRepoPath} status={status} onSelectRepo={path => {
              if (path !== effectiveRepoPath) switchRepo(path);
            }}
            connected={connected} loading={loadPhase === "loading" && !status} refreshing={refreshing}
            onRefresh={() => void loadCollabStatus(true)}
            onCancelRefresh={() => { refreshGenRef.current++; setRefreshing(false); }}
            onExpand={onExpand} expanded={expanded} readOnly={readOnly}
            filter={filter} onFilterChange={next => { setFilter(next); setCheckedWorktrees(new Set()); }}
            filterCounts={filterCounts} selectedBatchCount={checkedWorktrees.size}
            onClearBatchSelection={() => setCheckedWorktrees(new Set())}
            onOpenCommitPlan={() => openCommitPlan()} onOpenHistory={() => setHistory(true)}
            onOpenParallel={() => useShell.getState().openDockTab("worktrees")}
          />}
        {listPane}
      </div></div> : <>
        {page === "diff" && <div className="go-back">
          <button className="oc-button oc-button--compact gap-2" onClick={returnToList}>
            <ArrowLeft size={14} />{history ? "返回提交记录" : tab === "branches" ? "返回分支" : "返回工作树"}
          </button>
        </div>}
        {detailPane}
      </>}
    </div>
  );
}
