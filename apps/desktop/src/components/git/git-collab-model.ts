import {
  DEFAULT_PROTECTED_BRANCHES,
  GIT_COLLAB_ERROR_CODES,
  GIT_COLLAB_RPC_METHODS,
  canReconcileOpState,
  isTerminalOpState,
  type CollabBranchesResult,
  type CollabStatusResult,
  type ExecutionOrigin,
  type GitAction,
  type GitBranchView,
  type GitCollabErrorCode,
  type GitCollabResponse,
  type GitCommitTargetPlan,
  type GitDiscardPlan,
  type GitMergePlan,
  type GitOperationError,
  type GitOperationPlan,
  type GitOperationReceipt,
  type GitOperationTargetPlan,
  type GitOperationTargetReceipt,
  type GitPlanFile,
  type GitPlanIntent,
  type GitPushPlan,
  type GitWorktreeView,
  type OpState,
  type WorktreeSource
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";

export type WorktreeFilter = "all" | "dirty" | "unpushed" | "conflict" | "inaccessible";

export type CollabLoadPhase = "idle" | "loading" | "ready" | "error";

export type ExecutionPhase = "idle" | "validating" | "staging" | "executing" | "refreshing" | "done" | "uncertain";

export interface FourPartNotice {
  what: string;
  scope: string;
  sideEffect: string;
  nextStep: string;
  tone: "warn" | "danger" | "info";
}

export interface GitCollabClient {
  getStatus(cwd: string, refreshToken?: string): Promise<CollabStatusResult>;
  getBranches(cwd: string): Promise<CollabBranchesResult>;
  createPlan(params: { cwd?: string; projectPath?: string; intent: GitPlanIntent }): Promise<GitOperationPlan>;
  createMergePlan(params: {
    cwd: string;
    sourceBranch: string;
    targetBranch: string;
    allowTempIntegration?: boolean;
  }): Promise<GitOperationPlan>;
  createPushPlan(params: {
    cwd: string;
    branch?: string;
    remote?: string;
    setUpstream?: boolean;
  }): Promise<GitOperationPlan>;
  createDiscardPlan(params: {
    cwd: string;
    worktreePath: string;
    paths?: string[];
    all?: boolean;
  }): Promise<GitOperationPlan>;
  executeCommit(params: {
    planId: string;
    planFingerprint: string;
    targets: Array<{ targetKey: string; paths?: string[] }>;
    message?: string;
    approvalId?: string;
    confirmToken?: string;
    origin: ExecutionOrigin;
    taskId?: string;
    botId?: string;
  }): Promise<GitOperationReceipt>;
  executeMerge(params: {
    planId: string;
    planFingerprint: string;
    targetKey: string;
    approvalId?: string;
    confirmToken?: string;
    origin: ExecutionOrigin;
    taskId?: string;
    botId?: string;
  }): Promise<GitOperationReceipt>;
  executePush(params: {
    planId: string;
    planFingerprint: string;
    targetKey: string;
    approvalId?: string;
    confirmToken?: string;
    origin: ExecutionOrigin;
    taskId?: string;
    botId?: string;
  }): Promise<GitOperationReceipt>;
  executeDiscard(params: {
    planId: string;
    planFingerprint: string;
    targetKey: string;
    approvalId?: string;
    confirmToken?: string;
    origin: ExecutionOrigin;
  }): Promise<GitOperationReceipt>;
  reconcile(operationId: string, expectedPlanFingerprint?: string): Promise<GitOperationReceipt>;
  cancelApproval(params: { approvalId?: string; operationId?: string }): Promise<{ cancelled: boolean }>;
}

export class GitCollabRpcError extends Error {
  readonly code: GitCollabErrorCode;
  readonly detail?: GitOperationError["detail"];

  constructor(error: GitOperationError) {
    super(error.message);
    this.name = "GitCollabRpcError";
    this.code = error.code;
    this.detail = error.detail;
  }
}

function unwrapResponse<T>(raw: GitCollabResponse<T> | T): T {
  if (raw && typeof raw === "object" && "ok" in raw) {
    const resp = raw as GitCollabResponse<T>;
    if (resp.ok) return resp.result;
    throw new GitCollabRpcError(resp.error);
  }
  return raw as T;
}

const KNOWN_ERROR_CODE_SET = new Set<string>(GIT_COLLAB_ERROR_CODES);

export function extractGitCollabError(err: unknown): GitOperationError {
  if (err instanceof GitCollabRpcError) {
    return { code: err.code, message: err.message, detail: err.detail };
  }
  if (err && typeof err === "object") {
    const obj = err as { code?: string; message?: string; data?: { code?: string; detail?: GitOperationError["detail"] } };
    const code = (obj.data?.code ?? obj.code) as GitCollabErrorCode | undefined;
    if (typeof code === "string" && KNOWN_ERROR_CODE_SET.has(code)) {
      return {
        code,
        message: obj.message ?? String(err),
        detail: obj.data?.detail
      };
    }
    const rawMsg = typeof obj.message === "string" ? obj.message.trim() : "";
    if (rawMsg) {
      for (const known of GIT_COLLAB_ERROR_CODES) {
        if (rawMsg === known || rawMsg.startsWith(`${known}：`) || rawMsg.startsWith(`${known}:`)) {
          return { code: known, message: rawMsg, detail: obj.data?.detail };
        }
      }
      if (rawMsg.includes("未开放远程 Git 写入") || rawMsg.includes("桌面端未开放远程")) {
        return { code: "REMOTE_WRITE_DISABLED", message: rawMsg };
      }
      if (rawMsg.includes("不在远程开放范围") || rawMsg.includes("无法确认仓库范围")) {
        return { code: "PROJECT_OUT_OF_SCOPE", message: rawMsg };
      }
      if (rawMsg.includes("不提供破坏性丢弃") || rawMsg.includes("只能在本机桌面端")) {
        return { code: "UNSUPPORTED_BY_SOURCE", message: rawMsg };
      }
    }
  }
  return {
    code: "INTERNAL",
    message: err instanceof Error ? err.message : String(err)
  };
}

/** A transport error after sending a write is not proof that the write failed. */
export function outcomeUnknown(error: unknown) {
  return typeof error === "object" && error !== null && "acceptance" in error &&
    (error.acceptance === "unknown" || error.acceptance === "accepted");
}

/** 通过本机 daemon RPC 调用冻结的 collab.* / git.*Plan / git.*Execute 契约，不直连旧写接口。 */
export function createDaemonGitCollabClient(): GitCollabClient {
  return {
    async getStatus(cwd, refreshToken) {
      const res = await daemonRpc.request<GitCollabResponse<CollabStatusResult> | CollabStatusResult>(
        GIT_COLLAB_RPC_METHODS.status,
        { cwd, refreshToken, includeBranches: true }
      );
      return unwrapResponse(res);
    },
    async getBranches(cwd) {
      const res = await daemonRpc.request<GitCollabResponse<CollabBranchesResult> | CollabBranchesResult>(
        GIT_COLLAB_RPC_METHODS.branches,
        { cwd }
      );
      return unwrapResponse(res);
    },
    async createPlan(params) {
      const res = await daemonRpc.request<GitCollabResponse<GitOperationPlan> | GitOperationPlan>(
        GIT_COLLAB_RPC_METHODS.plan,
        params
      );
      return unwrapResponse(res);
    },
    async createMergePlan(params) {
      const res = await daemonRpc.request<GitCollabResponse<GitOperationPlan> | GitOperationPlan>(
        GIT_COLLAB_RPC_METHODS.mergePlan,
        params
      );
      return unwrapResponse(res);
    },
    async createPushPlan(params) {
      const res = await daemonRpc.request<GitCollabResponse<GitOperationPlan> | GitOperationPlan>(
        GIT_COLLAB_RPC_METHODS.pushPlan,
        params
      );
      return unwrapResponse(res);
    },
    async createDiscardPlan(params) {
      const res = await daemonRpc.request<GitCollabResponse<GitOperationPlan> | GitOperationPlan>(
        GIT_COLLAB_RPC_METHODS.discardPlan,
        params
      );
      return unwrapResponse(res);
    },
    async executeCommit(params) {
      return unwrapResponse(await daemonRpc.request<GitCollabResponse<GitOperationReceipt> | GitOperationReceipt>(GIT_COLLAB_RPC_METHODS.commitExecute, params));
    },
    async executeMerge(params) {
      return unwrapResponse(await daemonRpc.request<GitCollabResponse<GitOperationReceipt> | GitOperationReceipt>(GIT_COLLAB_RPC_METHODS.mergeExecute, params));
    },
    async executePush(params) {
      return unwrapResponse(await daemonRpc.request<GitCollabResponse<GitOperationReceipt> | GitOperationReceipt>(GIT_COLLAB_RPC_METHODS.pushExecute, params));
    },
    async executeDiscard(params) {
      return unwrapResponse(await daemonRpc.request<GitCollabResponse<GitOperationReceipt> | GitOperationReceipt>(GIT_COLLAB_RPC_METHODS.discardExecute, params));
    },
    async reconcile(operationId, expectedPlanFingerprint) {
      return unwrapResponse(await daemonRpc.request<GitCollabResponse<GitOperationReceipt> | GitOperationReceipt>(GIT_COLLAB_RPC_METHODS.reconcile, {
        operationId,
        expectedPlanFingerprint
      }));
    },
    async cancelApproval(params) {
      return unwrapResponse(await daemonRpc.request<GitCollabResponse<{ cancelled: boolean }> | { cancelled: boolean }>(GIT_COLLAB_RPC_METHODS.approvalCancel, params));
    }
  };
}

/* ------------------------------------------------------------------ */
/* 类型守卫                                                            */
/* ------------------------------------------------------------------ */

export function isCommitTarget(target: GitOperationTargetPlan): target is GitCommitTargetPlan {
  return "files" in target && Array.isArray(target.files);
}

export function isMergeTarget(target: GitOperationTargetPlan): target is GitMergePlan {
  return "sourceBranch" in target && "targetBranch" in target;
}

export function isPushTarget(target: GitOperationTargetPlan): target is GitPushPlan {
  return "remote" in target && "localBranch" in target;
}

export function isDiscardTarget(target: GitOperationTargetPlan): target is GitDiscardPlan {
  return "trackedRestore" in target && "untrackedDelete" in target;
}

/* ------------------------------------------------------------------ */
/* 文案与展示辅助                                                      */
/* ------------------------------------------------------------------ */

export function compactPathSuffix(fullPath: string, segments = 2): string {
  const parts = fullPath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length <= segments) return fullPath;
  return `…/${parts.slice(-segments).join("/")}`;
}

export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  if (!timestamp) return "未刷新";
  const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (diffSec < 15) return "刚刚";
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const date = new Date(timestamp);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatExactTime(timestamp: number): string {
  if (!timestamp) return "—";
  const d = new Date(timestamp);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function sourceLabel(source: WorktreeSource, taskId?: string): string {
  switch (source) {
    case "primary":
      return "主工作树";
    case "orica_task":
      return taskId ? `Orica 任务 #${taskId.slice(-6)}` : "Orica 任务";
    case "orica_orphan":
      return taskId ? `Orica 历史任务 #${taskId.slice(-6)}` : "Orica 遗留工作树";
    case "external":
      return "外部工具工作树";
    case "manual":
      return "手动工作树";
  }
}

export function accessReasonLabel(worktree: GitWorktreeView): string {
  if (worktree.accessReason?.trim()) return worktree.accessReason.trim();
  switch (worktree.access) {
    case "missing":
      return "目录不存在或已被移走";
    case "permission":
      return "权限不足，无法读取";
    case "not_a_worktree":
      return "符号链接越界或已不再属于当前共享仓库";
    default:
      return "可访问";
  }
}

export function isolatedReasonLabel(reason?: CollabStatusResult["repo"]["isolatedReason"]): string {
  switch (reason) {
    case "tmpdir":
      return "位于临时沙箱目录";
    case "container_prefix":
      return "位于容器隔离目录";
    case "unregistered_root":
      return "未在已登记项目根目录下";
    default:
      return "位于隔离环境";
  }
}

export function isProtectedBranch(branch: string | null | undefined, protectedBranches?: readonly string[]): boolean {
  if (!branch) return false;
  const list = protectedBranches && protectedBranches.length > 0 ? protectedBranches : DEFAULT_PROTECTED_BRANCHES;
  return list.includes(branch);
}

export function worktreeTrackedDirtyCount(wt: GitWorktreeView): number {
  return wt.counts.staged + wt.counts.unstaged;
}

export function worktreeIsClean(wt: GitWorktreeView): boolean {
  return (
    wt.access === "ok" &&
    wt.counts.staged === 0 &&
    wt.counts.unstaged === 0 &&
    wt.counts.untracked === 0 &&
    wt.counts.conflict === 0 &&
    !wt.mergeInProgress
  );
}

export function canSelectForBatchCommit(wt: GitWorktreeView, repoIsolated: boolean): { allowed: boolean; reason?: string } {
  if (repoIsolated || wt.isolated) return { allowed: false, reason: "隔离环境仅支持只读查看" };
  if (wt.access !== "ok") return { allowed: false, reason: `工作树不可访问：${accessReasonLabel(wt)}` };
  if (wt.stale) return { allowed: false, reason: "工作树状态待核实，请先刷新" };
  if (wt.detached || !wt.branch || !wt.headSha) return { allowed: false, reason: "请先选择已有提交的本地分支" };
  if (wt.busy) return { allowed: false, reason: "工作树正在执行任务或 Git 写操作" };
  if (wt.counts.conflict > 0 || wt.mergeInProgress) return { allowed: false, reason: "存在未解决的冲突，需先解决冲突" };
  if (worktreeTrackedDirtyCount(wt) === 0 && wt.counts.untracked === 0) {
    return { allowed: false, reason: "工作树干净，暂无可提交改动" };
  }
  return { allowed: true };
}

export function canCommitWorktree(wt: GitWorktreeView, repoIsolated: boolean): { allowed: boolean; reason?: string } {
  return canSelectForBatchCommit(wt, repoIsolated);
}

export function canPushBranchLike(
  branch: string | null,
  unpushed: number | null,
  upstream: string | null,
  committed: number | null,
  options: { repoIsolated: boolean; accessOk: boolean; busy?: boolean; hasConflict?: boolean }
): { allowed: boolean; reason?: string } {
  if (options.repoIsolated) return { allowed: false, reason: "隔离环境禁止推送" };
  if (!options.accessOk) return { allowed: false, reason: "工作树不可访问，无法发起推送" };
  if (options.busy) return { allowed: false, reason: "正在执行其他操作" };
  if (options.hasConflict) return { allowed: false, reason: "存在未解决冲突，禁止推送" };
  if (!branch) return { allowed: false, reason: "处于分离 HEAD 状态，请先切换到具名分支" };
  if (upstream === null) {
    if (committed === 0) return { allowed: false, reason: "未设上游且暂无可推送提交" };
    return { allowed: true };
  }
  if ((unpushed ?? 0) <= 0) return { allowed: false, reason: "本地没有领先远端的未推送提交" };
  return { allowed: true };
}

export function canMergeBranch(
  branch: GitBranchView | null | undefined,
  targetBranch: string | null,
  options: { repoIsolated: boolean; hasConflict?: boolean; busy?: boolean }
): { allowed: boolean; reason?: string } {
  if (options.repoIsolated) return { allowed: false, reason: "隔离环境禁止合并" };
  if (options.busy) return { allowed: false, reason: "正在执行其他操作" };
  if (options.hasConflict) return { allowed: false, reason: "当前工作树存在未解决冲突，禁止发起新合并" };
  if (!branch) return { allowed: false, reason: "未检测到可合并的具名分支" };
  if (targetBranch && branch.name === targetBranch) return { allowed: false, reason: "源分支与目标分支相同" };
  if (targetBranch && branch.mergedInto?.[targetBranch]) {
    return { allowed: false, reason: "已合入目标分支，无新改动可合并" };
  }
  return { allowed: true };
}

export function isRemoteBranch(branch: Pick<GitBranchView, "name">): boolean {
  return branch.name.startsWith("refs/remotes/");
}

export function formatBranchDisplayName(name: string): string {
  return name.replace(/^refs\/(?:remotes|heads)\//, "");
}

export function localBranches(branches: GitBranchView[]): GitBranchView[] {
  return branches.filter((b) => !isRemoteBranch(b));
}

export function remoteBranches(branches: GitBranchView[]): GitBranchView[] {
  return branches.filter((b) => isRemoteBranch(b));
}

export function worktreeHasUnpushed(wt: GitWorktreeView): boolean {
  if (wt.access !== "ok" || !wt.branch) return false;
  if ((wt.counts.unpushed ?? 0) > 0) return true;
  if (wt.upstream === null) {
    return (wt.counts.committed ?? 0) > 0;
  }
  return false;
}

export function localBranchHasUnpushed(branch: GitBranchView, defaultMergeTarget?: string | null): boolean {
  if (isRemoteBranch(branch)) return false;
  // Without tracking data we cannot infer whether a branch was already published.
  // Keep the explicit publish action available on its detail page.
  if (!branch.upstream && defaultMergeTarget && branch.mergedInto?.[defaultMergeTarget]) return false;
  return (branch.ahead ?? 0) > 0;
}

export function filterWorktrees(worktrees: GitWorktreeView[], filter: WorktreeFilter): GitWorktreeView[] {
  switch (filter) {
    case "all":
      return worktrees;
    case "dirty":
      return worktrees.filter(
        (wt) => wt.access === "ok" && (wt.counts.staged > 0 || wt.counts.unstaged > 0 || wt.counts.untracked > 0)
      );
    case "unpushed":
      return worktrees.filter((wt) => worktreeHasUnpushed(wt));
    case "conflict":
      return worktrees.filter((wt) => wt.counts.conflict > 0 || wt.mergeInProgress);
    case "inaccessible":
      return worktrees.filter((wt) => wt.access !== "ok");
  }
}

export function orphanBranches(branches: GitBranchView[]): GitBranchView[] {
  return localBranches(branches).filter((b) => b.worktrees.length === 0);
}

export function filterOrphanBranches(
  branches: GitBranchView[],
  filter: WorktreeFilter,
  defaultMergeTarget?: string | null
): GitBranchView[] {
  const orphans = orphanBranches(branches);
  switch (filter) {
    case "all":
      return orphans;
    case "unpushed":
      return orphans.filter((b) => localBranchHasUnpushed(b, defaultMergeTarget));
    case "dirty":
    case "conflict":
    case "inaccessible":
      return [];
  }
}

/* ------------------------------------------------------------------ */
/* 四段式错误文案（PRD §7.3 / RFC §3.3）                                */
/* ------------------------------------------------------------------ */

export function formatFourPartError(error: GitOperationError): FourPartNotice {
  const paths = error.detail?.paths?.length ? `涉及路径：${error.detail.paths.slice(0, 6).join("、")}` : "";
  switch (error.code) {
    case "PLAN_STALE":
      return {
        what: "目标状态已变化，旧确认卡已自动失效",
        scope: error.message || "仓库提交、暂存区或远端引用在确认期间发生变更",
        sideEffect: "未执行任何操作，本地仓库与远端均无副作用",
        nextStep: "请重新加载最新状态并生成新的确认卡后再次确认",
        tone: "warn"
      };
    case "PLAN_EXPIRED":
    case "APPROVAL_EXPIRED":
      return {
        what: "计划或审批已过期",
        scope: error.message || "超过有效期（计划 10 分钟 / 审批 5 分钟）",
        sideEffect: "未执行任何 Git 操作，无副作用",
        nextStep: "请刷新仓库状态后重新发起计划与确认",
        tone: "warn"
      };
    case "APPROVAL_SCOPE_MISMATCH":
      return {
        what: "审批范围与当前执行计划不一致",
        scope: error.message || "审批绑定的指纹或目标列表已不匹配",
        sideEffect: "已阻断执行，未修改任何工作区或分支",
        nextStep: "请取消本次操作并重新发起审批",
        tone: "warn"
      };
    case "IDENTITY_MISSING":
      return {
        what: "缺少 Git 提交身份（user.name 或 user.email）",
        scope: error.message || "当前工作树无法生成提交",
        sideEffect: "未修改任何文件，也未自动代填身份",
        nextStep: "请在终端运行 git config user.name \"Your Name\" && git config user.email \"you@example.com\" 后重试",
        tone: "danger"
      };
    case "HOOK_FAILED":
      return {
        what: "提交钩子（pre-commit / commit-msg）执行失败",
        scope: error.message || "该工作树提交中止",
        sideEffect: "已保留暂存区与工作区改动，其他工作树的提交结果不受影响",
        nextStep: "修复钩子报错后，点击「仅重试失败项」重新预检并提交",
        tone: "danger"
      };
    case "CONFLICT_PRESENT":
    case "MERGE_CONFLICT_ABORTED":
      return {
        what: error.code === "MERGE_CONFLICT_ABORTED" ? "执行合并时检测到冲突，已自动停止" : "当前工作树存在未解决冲突",
        scope: paths || error.message || "冲突文件尚未标记解决",
        sideEffect: "合并已停止，未生成合并提交，未推送至远端",
        nextStep: "请在编辑器中解决冲突并标记后重试，或放弃本次合并恢复原状",
        tone: "danger"
      };
    case "MERGE_ABORT_FAILED":
      return {
        what: "冲突中止（git merge --abort）未能彻底清理",
        scope: error.message || "目标工作树可能残留 MERGE_HEAD",
        sideEffect: "未自动强制清理，已保护当前工作区内容",
        nextStep: "请在本地终端检查 git status 并手动执行 git merge --abort 后刷新",
        tone: "danger"
      };
    case "BLOCKED_DIRTY":
      return {
        what: "目标工作树存在未提交改动，已阻断合并",
        scope: error.message || "目标分支所在工作树不干净",
        sideEffect: "未修改目标工作树或分支历史（不会自动 stash）",
        nextStep: "请先提交或显式丢弃目标工作树的改动后再发起合并",
        tone: "warn"
      };
    case "NO_TARGET_WORKTREE":
      return {
        what: "目标分支当前没有检出工作树",
        scope: error.message || "默认仅在目标分支已有干净工作树时执行本地合并",
        sideEffect: "未创建临时目录，也未改动任何分支引用",
        nextStep: "可先在本地检出目标分支，或在合并计划中显式开启「使用临时集成分支」",
        tone: "warn"
      };
    case "ALREADY_MERGED":
      return {
        what: "源分支改动已包含在目标分支中",
        scope: error.message || "无新改动可合并",
        sideEffect: "未产生空合并提交",
        nextStep: "无需重复合并，可直接查看分支历史或发起独立推送",
        tone: "info"
      };
    case "CROSS_REPO_REF":
      return {
        what: "跨克隆或跨仓库分支不可直接本地合并",
        scope: error.message || "源与目标不属于同一共享 Git common-dir",
        sideEffect: "未执行任何合并",
        nextStep: "请先经远端推送与同步后再操作",
        tone: "warn"
      };
    case "PUSH_NOT_FAST_FORWARD":
      return {
        what: "远端拒绝非快进推送",
        scope: error.detail?.remoteOutput || error.message || "远端分支存在本地未包含的新提交",
        sideEffect: "未推送任何提交，未使用强制推送（--force 已硬禁止）",
        nextStep: "请先合并远端新提交后再推送，或改推一个新的分支名",
        tone: "danger"
      };
    case "PUSH_NO_PERMISSION":
      return {
        what: "远端鉴权或写入权限不足",
        scope: error.message || "远端仓库拒绝本次推送",
        sideEffect: "未推送任何提交，本地提交完整保留",
        nextStep: "请检查本机 Git 凭据/SSH Key 或分支保护权限后重试",
        tone: "danger"
      };
    case "PUSH_REJECTED_OTHER":
      return {
        what: "远端拒绝本次推送",
        scope: error.detail?.remoteOutput || error.message || "命中远端分支保护、钩子或需要通过 PR 合入",
        sideEffect: "未推送任何提交，未使用强制推送",
        nextStep: "建议改推特性分支并在推送成功后创建 Pull Request",
        tone: "danger"
      };
    case "PUSH_UNCERTAIN":
      return {
        what: "上次推送结果待核实（网络中断或超时）",
        scope: error.message || "未能收到远端最终确认",
        sideEffect: "系统未自动重复推送，避免产生重复或意外覆盖",
        nextStep: "请点击「核对状态」重新查询远端分支 SHA，核实后再决定是否发起新推送计划",
        tone: "warn"
      };
    case "REMOTE_WRITE_DISABLED":
      return {
        what: "当前为远程只读模式",
        scope: "本机桌面端未开启「允许远程 Git 写操作」",
        sideEffect: "已拒绝写请求，仓库无任何改动",
        nextStep: "如需远程操作，请前往桌面端「设置 → 连接 → 权限」开启并配置项目白名单",
        tone: "warn"
      };
    case "PROJECT_OUT_OF_SCOPE":
      return {
        what: "无权访问此仓库",
        scope: "当前项目不在桌面端 allowedProjects 白名单授权范围内",
        sideEffect: "未读取也未执行任何操作",
        nextStep: "请切换至已授权项目，或在桌面端补充白名单",
        tone: "danger"
      };
    case "ISOLATED_REPO":
      return {
        what: "隔离环境仓库，仅支持只读查看",
        scope: error.message || "该仓库位于沙箱或未登记目录",
        sideEffect: "已拒绝所有写入、合并、推送和丢弃请求",
        nextStep: "仅可只读浏览差异与已提交历史",
        tone: "warn"
      };
    case "WORKTREE_INACCESSIBLE":
    case "NOT_A_WORKTREE":
      return {
        what: "目标工作树不可访问",
        scope: error.message || "目录不存在、权限不足或符号链接越界",
        sideEffect: "已排除出本次操作，未对其他工作树产生副作用",
        nextStep: "请点击「重试定位」，已提交改动仍可从分支查看",
        tone: "danger"
      };
    case "GIT_LOCKED":
    case "TARGET_BUSY":
      return {
        what: error.code === "GIT_LOCKED" ? "Git 锁被占用" : "目标工作树正在执行任务或写操作",
        scope: error.message || "存在并发写入（如 index.lock 或运行中的 Orica 任务）",
        sideEffect: "已中止本次写操作，未破坏索引",
        nextStep: "请等待外部工具或运行中任务结束后刷新并重试",
        tone: "warn"
      };
    case "SECOND_CONFIRM_REQUIRED":
      return {
        what: "该操作需要二次强确认",
        scope: error.message || "涉及受保护分支、外部工具工作树、新建远端分支或不可撤销丢弃",
        sideEffect: "尚未执行任何写入",
        nextStep: "请完成二次确认弹窗后继续",
        tone: "warn"
      };
    case "APPROVAL_REQUIRED":
      return {
        what: "该操作需要人工审批",
        scope: error.message || "Bot 发起或远程写操作必须经人工确认",
        sideEffect: "尚未执行任何 Git 命令",
        nextStep: "请在审批队列中核对计划详情并决定是否批准",
        tone: "warn"
      };
    case "UNSUPPORTED_BY_SOURCE":
      return {
        what: "当前来源不支持该操作",
        scope: error.message || "此动作仅限本机桌面端或尚未对当前入口开放",
        sideEffect: "已拒绝执行，仓库未发生任何变化",
        nextStep: "请在本机桌面端使用受支持的提交、合并或推送入口",
        tone: "warn"
      };
    default:
      return {
        what: error.message || "Git 协同操作未完成",
        scope: paths || `错误码：${error.code}`,
        sideEffect: "未自动重试或强推，请以最新扫描状态为准",
        nextStep: "请刷新仓库状态核对后再决定下一步",
        tone: "danger"
      };
  }
}

export function actionTitle(action: GitAction, count: number): string {
  switch (action) {
    case "commit":
      return `将提交 · ${count} 个工作树（仅本地，不推送）`;
    case "merge":
      return "将本地合并（不推送至远端）";
    case "push":
      return `将推送至远端 · ${count} 个分支（禁用 --force）`;
    case "discard":
      return "将永久丢弃改动（不可撤销）";
    case "integrate":
      return `整合计划 · ${count} 项`;
  }
}

export function actionConfirmButtonLabel(action: GitAction, selectedCount: number, primaryTarget?: GitOperationTargetPlan): string {
  switch (action) {
    case "commit":
      return `确认提交 ${selectedCount} 个工作树（不推送）`;
    case "merge":
      if (primaryTarget && isMergeTarget(primaryTarget)) {
        return `确认本地合并 ${primaryTarget.sourceBranch} → ${primaryTarget.targetBranch}（不推送）`;
      }
      return "确认本地合并（不推送）";
    case "push":
      if (primaryTarget && isPushTarget(primaryTarget)) {
        return `确认推送至 ${primaryTarget.remote}/${primaryTarget.remoteBranch}`;
      }
      return `确认推送 ${selectedCount} 个分支`;
    case "discard":
      return "确认永久丢弃改动";
    case "integrate":
      return "确认执行计划";
  }
}

export function planFingerprintOf(plan: GitOperationPlan): string {
  if (plan.planFingerprint) return plan.planFingerprint;
  if (plan.targets.length === 1 && plan.targets[0].fingerprint) return plan.targets[0].fingerprint;
  throw new GitCollabRpcError({ code: "PLAN_STALE", message: "缺少完整的计划校验信息，请刷新并更新本机引擎" });
}

/** A plan without a message is a read-only preview. Bind the user's final text
 * to the same reviewed content, then send only the explicitly chosen paths. */
export async function executePreviewedCommit(
  client: GitCollabClient, cwd: string,
  request: { plan: GitOperationPlan; targets: Array<{ targetKey: string; paths: string[]; message: string }>; confirmToken?: string }
) {
  const { plan, targets, confirmToken } = request;
  const stale = () => new GitCollabRpcError({ code: "PLAN_STALE", message: "预览后文件或工作树已变化，请重新核对" });
  if (targets.some(({ message }) => !message.trim() || message.length > 8000 || message.includes("\0"))) {
    throw new GitCollabRpcError({ code: "COMMIT_MESSAGE_EMPTY", message: "请填写有效的提交说明" });
  }
  if (plan.action !== "commit" || plan.expiresAt <= Date.now() || !targets.length ||
      new Set(targets.map(t => t.targetKey)).size !== targets.length) throw stale();
  const selected = targets.map(({ targetKey, paths }) => {
    const old = plan.targets.find(t => t.targetKey === targetKey);
    if (!old || !isCommitTarget(old) || old.blockReason || !old.snapshotFingerprint || !paths?.length ||
        new Set(paths).size !== paths.length || paths.some(path => !old.files.some(f => f.selected && f.path === path))) throw stale();
    return old;
  });
  const bound = await client.createPlan({ cwd, intent: {
    action: "commit", includeUntracked: true,
    targets: selected.map(({ worktreePath, branch }, i) => ({ worktreePath, branch, message: targets[i].message }))
  } });
  if (plan.expiresAt <= Date.now() || bound.expiresAt <= Date.now() || bound.repo.repoId !== plan.repo.repoId || bound.action !== "commit" ||
      bound.targets.length !== selected.length ||
      selected.some((old, i) => !bound.targets.some(t => isCommitTarget(t) && !t.blockReason && t.targetKey === old.targetKey &&
        t.message === targets[i].message &&
        t.snapshotFingerprint === old.snapshotFingerprint && t.worktreePath === old.worktreePath && t.branch === old.branch))) throw stale();
  return client.executeCommit({ planId: bound.planId, planFingerprint: planFingerprintOf(bound),
    targets: targets.map(({ targetKey, paths }) => ({ targetKey, paths })), confirmToken, origin: "desktop" });
}

export function receiptSummary(receipt: GitOperationReceipt): {
  done: number;
  failed: number;
  uncertain: number;
  notRun: number;
  skipped: number;
  partialFailure: boolean;
  retryableTargets: GitOperationTargetReceipt[];
  canReconcile: boolean;
  terminal: boolean;
} {
  let done = 0;
  let failed = 0;
  let uncertain = 0;
  let notRun = 0;
  let skipped = 0;
  const retryableTargets: GitOperationTargetReceipt[] = [];
  for (const t of receipt.targets) {
    if (t.status === "done") done++;
    else if (t.status === "failed") {
      failed++;
      if (t.retryable) retryableTargets.push(t);
    } else if (t.status === "uncertain") uncertain++;
    else if (t.status === "skipped") skipped++;
    else notRun++;
  }
  return {
    done,
    failed,
    uncertain,
    notRun,
    skipped,
    partialFailure: done > 0 && failed > 0,
    retryableTargets,
    canReconcile: canReconcileOpState(receipt.state) || uncertain > 0,
    terminal: isTerminalOpState(receipt.state)
  };
}

export function opStateLabel(state: OpState): string {
  switch (state) {
    case "planned":
      return "待确认";
    case "approved":
      return "已审批";
    case "executing":
      return "执行中";
    case "done":
      return "已完成";
    case "failed":
      return "存在失败";
    case "uncertain":
      return "结果待核实";
    case "aborted":
      return "已中止";
  }
}

export function executionStageSteps(action: GitAction): ReadonlyArray<{ id: ExecutionPhase; label: string }> {
  if (action === "commit") {
    return [
      { id: "validating", label: "校验快照" },
      { id: "staging", label: "暂存已选文件" },
      { id: "executing", label: "执行本地提交" },
      { id: "refreshing", label: "刷新状态" }
    ];
  }
  if (action === "merge") {
    return [
      { id: "validating", label: "校验快照" },
      { id: "executing", label: "执行本地合并" },
      { id: "refreshing", label: "刷新状态" }
    ];
  }
  if (action === "push") {
    return [
      { id: "validating", label: "校验远端快照" },
      { id: "executing", label: "推送至远端" },
      { id: "refreshing", label: "核对远端引用" }
    ];
  }
  return [
    { id: "validating", label: "校验快照" },
    { id: "executing", label: "执行丢弃" },
    { id: "refreshing", label: "刷新状态" }
  ];
}

/* ------------------------------------------------------------------ */
/* 模拟数据工厂（供组件测试与完整状态机验证）                           */
/* ------------------------------------------------------------------ */

export function createMockCollabStatus(overrides?: Partial<CollabStatusResult>): CollabStatusResult {
  const now = Date.now();
  const base: CollabStatusResult = {
    repo: {
      repoId: "repo_1a2b3c4d5e6f7890",
      commonDir: "/Users/dev/ocira/.git",
      primaryWorktree: "/Users/dev/ocira",
      name: "ocira",
      isolated: false,
      protectedBranches: ["main", "master"]
    },
    worktrees: [
      {
        worktreePath: "/Users/dev/ocira",
        branch: "main",
        headSha: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
        source: "primary",
        baseRef: "origin/main",
        access: "ok",
        isolated: false,
        upstream: "origin/main",
        counts: {
          staged: 1,
          unstaged: 2,
          untracked: 1,
          conflict: 0,
          committed: 0,
          unpushed: 0,
          behind: 1
        },
        mergeInProgress: false,
        busy: false,
        checkedAt: now - 8_000,
        stale: false
      },
      {
        worktreePath: "/Users/dev/ocira/.git/myagent-worktrees/worker_fe01",
        branch: "myagent/task_fe01",
        headSha: "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3",
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
        source: "orica_task",
        taskId: "task_fe01",
        taskTitle: "实现 Git 协同管理中心",
        baseRef: "main",
        access: "ok",
        isolated: false,
        upstream: null,
        counts: {
          staged: 0,
          unstaged: 3,
          untracked: 2,
          conflict: 0,
          committed: 2,
          unpushed: null,
          behind: null
        },
        mergeInProgress: false,
        busy: false,
        checkedAt: now - 5_000,
        stale: false
      },
      {
        worktreePath: "/Users/dev/worktrees/codex-ui",
        branch: "codex/ui-polish",
        headSha: "c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
        source: "external",
        baseRef: "main",
        access: "ok",
        isolated: false,
        upstream: "origin/codex/ui-polish",
        counts: {
          staged: 0,
          unstaged: 1,
          untracked: 0,
          conflict: 0,
          committed: 3,
          unpushed: 2,
          behind: 0
        },
        mergeInProgress: false,
        busy: false,
        checkedAt: now - 12_000,
        stale: false
      },
      {
        worktreePath: "/Users/dev/worktrees/deepseek-missing",
        branch: "deepseek/refactor",
        headSha: "d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5",
        detached: false,
        bare: false,
        locked: false,
        prunable: true,
        source: "external",
        baseRef: "main",
        access: "missing",
        accessReason: "目录已被移走或删除",
        isolated: false,
        upstream: null,
        counts: {
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflict: 0,
          committed: 1,
          unpushed: null,
          behind: null
        },
        mergeInProgress: false,
        busy: false,
        checkedAt: now - 300_000,
        stale: true
      }
    ],
    branches: [
      {
        name: "main",
        sha: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
        upstream: "origin/main",
        ahead: 0,
        behind: 1,
        worktrees: ["/Users/dev/ocira"],
        protected: true
      },
      {
        name: "myagent/task_fe01",
        sha: "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3",
        upstream: null,
        ahead: null,
        behind: null,
        worktrees: ["/Users/dev/ocira/.git/myagent-worktrees/worker_fe01"],
        protected: false,
        taskId: "task_fe01",
        mergedInto: { main: false }
      },
      {
        name: "codex/ui-polish",
        sha: "c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
        upstream: "origin/codex/ui-polish",
        ahead: 2,
        behind: 0,
        worktrees: ["/Users/dev/worktrees/codex-ui"],
        protected: false,
        mergedInto: { main: false }
      },
      {
        name: "deepseek/orphan-fix",
        sha: "e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6",
        upstream: null,
        ahead: null,
        behind: null,
        worktrees: [],
        protected: false,
        mergedInto: { main: false }
      },
      {
        name: "feat/already-merged",
        sha: "f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1",
        upstream: "origin/feat/already-merged",
        ahead: 0,
        behind: 0,
        worktrees: [],
        protected: false,
        mergedInto: { main: true }
      }
    ],
    summary: {
      worktrees: 4,
      branches: 5,
      pendingTracked: 7,
      unpushedBranches: 3,
      conflicts: 0,
      inaccessible: 1
    },
    checkedAt: now,
    truncated: false
  };
  return { ...base, ...overrides };
}

export function createMockCommitPlan(overrides?: Partial<GitOperationPlan>): GitOperationPlan {
  const now = Date.now();
  const filesTask: GitPlanFile[] = [
    { path: "apps/desktop/src/components/git/GitPanel.tsx", group: "modified", selected: true, additions: 42, deletions: 18 },
    { path: "apps/desktop/src/components/git/GitCollabWorkspace.tsx", group: "staged", selected: true, additions: 120, deletions: 0 },
    { path: "notes/draft.tmp", group: "untracked", selected: false }
  ];
  const filesExternal: GitPlanFile[] = [
    { path: "apps/desktop/src/styles/codex.css", group: "modified", selected: true, additions: 8, deletions: 2 }
  ];
  return {
    planId: "plan_commit_001",
    action: "commit",
    repo: createMockCollabStatus().repo,
    createdAt: now,
    expiresAt: now + 10 * 60_000,
    targets: [
      {
        targetKey: "tk_task_fe01",
        worktreePath: "/Users/dev/ocira/.git/myagent-worktrees/worker_fe01",
        branch: "myagent/task_fe01",
        source: "orica_task",
        headSha: "b2c3d4e5f6a1",
        indexDigest: "idx_111",
        files: filesTask,
        fingerprint: "fp_commit_fe01",
        requiresSecondConfirm: false
      },
      {
        targetKey: "tk_codex_ui",
        worktreePath: "/Users/dev/worktrees/codex-ui",
        branch: "codex/ui-polish",
        source: "external",
        headSha: "c3d4e5f6a1b2",
        indexDigest: "idx_222",
        files: filesExternal,
        fingerprint: "fp_commit_codex",
        requiresSecondConfirm: true,
        secondConfirmToken: "sec_token_codex"
      }
    ],
    excludes: [
      { kind: "worktree", label: "deepseek/refactor", reason: "目录不可访问，未纳入本次计划" },
      { kind: "untracked", label: "notes/draft.tmp", reason: "未跟踪文件默认不纳入提交" },
      { kind: "remote", label: "origin", reason: "仅本地提交，不会合并或推送到远端" }
    ],
    message: "feat(git): 实现跨编辑器 Git 协同面板",
    effects: {
      touchesWorktree: false,
      createsCommit: true,
      leavesMachine: false,
      reversible: true
    },
    requiresSecondConfirm: true,
    ...overrides
  };
}

export function createMockMergePlan(overrides?: Partial<GitMergePlan>, planOverrides?: Partial<GitOperationPlan>): GitOperationPlan {
  const now = Date.now();
  const target: GitMergePlan = {
    targetKey: "tk_merge_codex_main",
    repoId: "repo_1a2b3c4d5e6f7890",
    sourceBranch: "codex/ui-polish",
    sourceSha: "c3d4e5f6a1b2",
    targetBranch: "main",
    targetSha: "a1b2c3d4e5f6",
    targetWorktreePath: "/Users/dev/ocira",
    strategy: "merge-no-ff",
    commits: [
      { sha: "c3d4e5f", subject: "style: 调整工作树状态行间距" },
      { sha: "99aa11b", subject: "feat: 补充键盘方向键筛选" }
    ],
    changedFiles: 4,
    alreadyMerged: false,
    conflicts: [],
    wouldConflict: false,
    targetProtected: true,
    targetDirty: false,
    requiresSecondConfirm: true,
    fingerprint: "fp_merge_001",
    secondConfirmToken: "sec_token_merge_001",
    ...overrides
  };
  return {
    planId: "plan_merge_001",
    action: "merge",
    repo: createMockCollabStatus().repo,
    createdAt: now,
    expiresAt: now + 10 * 60_000,
    targets: [target],
    excludes: [
      { kind: "remote", label: "origin/main", reason: "仅在本地合并，不自动推送到远端" }
    ],
    effects: {
      touchesWorktree: true,
      createsCommit: true,
      leavesMachine: false,
      reversible: true
    },
    requiresSecondConfirm: target.requiresSecondConfirm,
    ...planOverrides
  };
}

export function createMockPushPlan(overrides?: Partial<GitPushPlan>, planOverrides?: Partial<GitOperationPlan>): GitOperationPlan {
  const now = Date.now();
  const target: GitPushPlan = {
    targetKey: "tk_push_codex",
    repoId: "repo_1a2b3c4d5e6f7890",
    remote: "origin",
    localBranch: "codex/ui-polish",
    localSha: "c3d4e5f6a1b2",
    remoteBranch: "codex/ui-polish",
    remoteExists: true,
    createsRemoteBranch: false,
    setUpstream: false,
    beforeRemoteSha: "889900112233",
    commits: [
      { sha: "c3d4e5f", subject: "style: 调整工作树状态行间距" },
      { sha: "99aa11b", subject: "feat: 补充键盘方向键筛选" }
    ],
    targetProtected: false,
    requiresSecondConfirm: false,
    fingerprint: "fp_push_001",
    ...overrides
  };
  return {
    planId: "plan_push_001",
    action: "push",
    repo: createMockCollabStatus().repo,
    createdAt: now,
    expiresAt: now + 10 * 60_000,
    targets: [target],
    excludes: [
      { kind: "branch", label: "main、myagent/task_fe01", reason: "其余分支不受本次推送影响" }
    ],
    effects: {
      touchesWorktree: false,
      createsCommit: false,
      leavesMachine: true,
      reversible: true
    },
    requiresSecondConfirm: target.requiresSecondConfirm,
    ...planOverrides
  };
}

export function createMockDiscardPlan(overrides?: Partial<GitDiscardPlan>): GitOperationPlan {
  const now = Date.now();
  const target: GitDiscardPlan = {
    targetKey: "tk_discard_main",
    repoId: "repo_1a2b3c4d5e6f7890",
    worktreePath: "/Users/dev/ocira",
    branch: "main",
    trackedRestore: ["apps/desktop/src/components/RightDock.tsx"],
    untrackedDelete: ["notes/temp-debug.log"],
    indexDigest: "idx_main_001",
    irreversible: true,
    fingerprint: "fp_discard_001",
    secondConfirmToken: "sec_token_discard_001",
    ...overrides
  };
  return {
    planId: "plan_discard_001",
    action: "discard",
    repo: createMockCollabStatus().repo,
    createdAt: now,
    expiresAt: now + 10 * 60_000,
    targets: [target],
    excludes: [{ kind: "worktree", label: "其余 3 个工作树", reason: "不会受本次丢弃影响" }],
    effects: {
      touchesWorktree: true,
      createsCommit: false,
      leavesMachine: false,
      reversible: false
    },
    requiresSecondConfirm: true
  };
}
