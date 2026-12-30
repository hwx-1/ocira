import {
  DEFAULT_PROTECTED_BRANCHES,
  GIT_COLLAB_RPC_METHODS,
  canReconcileOpState,
  isTerminalOpState,
  type CollabBranchesResult,
  type CollabStatusResult,
  type GitAction,
  type GitBranchView,
  type GitCollabErrorCode,
  type GitCollabResponse,
  type GitCommitTargetPlan,
  type GitFileChange,
  type GitMergePlan,
  type GitOperationError,
  type GitOperationPlan,
  type GitOperationReceipt,
  type GitOperationTargetPlan,
  type GitOperationTargetReceipt,
  type GitPushPlan,
  type GitWorktreeView,
  type WorktreeSource
} from "@myagent/protocol-sdk";

export type RemoteWorktreeFilter = "all" | "dirty" | "unpushed" | "conflict" | "inaccessible";

export interface RemoteDiffData {
  worktreePath: string;
  branch: string | null;
  files: GitFileChange[];
  diffsByPath: Record<string, string>;
}

export interface RemoteGitCollabAdapter {
  getStatus(cwd: string, refreshToken?: string): Promise<CollabStatusResult>;
  getBranches(cwd: string): Promise<CollabBranchesResult>;
  getChanges(cwd: string): Promise<{ files: GitFileChange[] }>;
  getFileDiff(cwd: string, path: string): Promise<string>;
  createPlan(params: {
    cwd: string;
    intent: {
      action: "commit" | "merge" | "push";
      targets?: Array<{ worktreePath?: string; branch?: string }>;
      includeUntracked?: boolean;
      message?: string;
    };
  }): Promise<GitOperationPlan>;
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
  executeCommit(params: {
    planId: string;
    planFingerprint: string;
    targets: Array<{ targetKey: string; paths?: string[] }>;
    message?: string;
    approvalId?: string;
    confirmToken?: string;
    origin: "remote";
  }): Promise<GitOperationReceipt>;
  executeMerge(params: {
    planId: string;
    planFingerprint: string;
    targetKey: string;
    approvalId?: string;
    confirmToken?: string;
    origin: "remote";
  }): Promise<GitOperationReceipt>;
  executePush(params: {
    planId: string;
    planFingerprint: string;
    targetKey: string;
    approvalId?: string;
    confirmToken?: string;
    origin: "remote";
  }): Promise<GitOperationReceipt>;
  reconcile(operationId: string): Promise<GitOperationReceipt>;
}

export interface RemoteRpcRequester {
  request<T>(method: string, params?: unknown): Promise<T>;
}

export class RemoteGitCollabError extends Error {
  readonly code: GitCollabErrorCode;
  readonly detail?: GitOperationError["detail"];

  constructor(error: GitOperationError) {
    super(error.message);
    this.name = "RemoteGitCollabError";
    this.code = error.code;
    this.detail = error.detail;
  }
}

function unwrap<T>(raw: GitCollabResponse<T> | T): T {
  if (raw && typeof raw === "object" && "ok" in raw) {
    const resp = raw as GitCollabResponse<T>;
    if (resp.ok) return resp.result;
    throw new RemoteGitCollabError(resp.error);
  }
  return raw as T;
}

export function extractRemoteGitError(err: unknown): GitOperationError {
  if (err instanceof RemoteGitCollabError) {
    return { code: err.code, message: err.message, detail: err.detail };
  }
  if (err && typeof err === "object") {
    const obj = err as { code?: string; message?: string; data?: { code?: string; detail?: GitOperationError["detail"] } };
    const code = (obj.data?.code ?? obj.code) as GitCollabErrorCode | undefined;
    if (code) {
      return { code, message: obj.message ?? String(err), detail: obj.data?.detail };
    }
  }
  return { code: "INTERNAL", message: err instanceof Error ? err.message : String(err) };
}

/** 经端到端加密通道调用桌面宿主冻结 RPC，远程永久不暴露 discardExecute。 */
export function createRemoteGitCollabAdapter(requester: RemoteRpcRequester): RemoteGitCollabAdapter {
  return {
    async getStatus(cwd, refreshToken) {
      return unwrap(
        await requester.request<GitCollabResponse<CollabStatusResult> | CollabStatusResult>(
          GIT_COLLAB_RPC_METHODS.status,
          { cwd, refreshToken, includeBranches: true }
        )
      );
    },
    async getBranches(cwd) {
      return unwrap(
        await requester.request<GitCollabResponse<CollabBranchesResult> | CollabBranchesResult>(
          GIT_COLLAB_RPC_METHODS.branches,
          { cwd }
        )
      );
    },
    async getChanges(cwd) {
      const res = await requester.request<{ files?: GitFileChange[] }>("git.changes", { cwd });
      return { files: res.files ?? [] };
    },
    async getFileDiff(cwd, path) {
      const res = await requester.request<{ diff?: string; unifiedDiff?: string }>("git.diff", { cwd, path });
      return res.diff ?? res.unifiedDiff ?? "";
    },
    async createPlan(params) {
      return unwrap(
        await requester.request<GitCollabResponse<GitOperationPlan> | GitOperationPlan>(
          GIT_COLLAB_RPC_METHODS.plan,
          params
        )
      );
    },
    async createMergePlan(params) {
      return unwrap(
        await requester.request<GitCollabResponse<GitOperationPlan> | GitOperationPlan>(
          GIT_COLLAB_RPC_METHODS.mergePlan,
          params
        )
      );
    },
    async createPushPlan(params) {
      return unwrap(
        await requester.request<GitCollabResponse<GitOperationPlan> | GitOperationPlan>(
          GIT_COLLAB_RPC_METHODS.pushPlan,
          params
        )
      );
    },
    async executeCommit(params) {
      return requester.request<GitOperationReceipt>(GIT_COLLAB_RPC_METHODS.commitExecute, params);
    },
    async executeMerge(params) {
      return requester.request<GitOperationReceipt>(GIT_COLLAB_RPC_METHODS.mergeExecute, params);
    },
    async executePush(params) {
      return requester.request<GitOperationReceipt>(GIT_COLLAB_RPC_METHODS.pushExecute, params);
    },
    async reconcile(operationId) {
      return requester.request<GitOperationReceipt>(GIT_COLLAB_RPC_METHODS.reconcile, { operationId });
    }
  };
}

export function isRemoteCommitTarget(target: GitOperationTargetPlan): target is GitCommitTargetPlan {
  return "files" in target && Array.isArray(target.files);
}

export function isRemoteMergeTarget(target: GitOperationTargetPlan): target is GitMergePlan {
  return "sourceBranch" in target && "targetBranch" in target;
}

export function isRemotePushTarget(target: GitOperationTargetPlan): target is GitPushPlan {
  return "remote" in target && "localBranch" in target;
}

export function compactPath(path: string, segments = 2): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length <= segments) return path;
  return `…/${parts.slice(-segments).join("/")}`;
}

export function remoteSourceLabel(source: WorktreeSource, taskId?: string): string {
  switch (source) {
    case "primary":
      return "主工作树";
    case "orica_task":
      return taskId ? `Orica 任务 #${taskId.slice(-6)}` : "Orica 任务";
    case "orica_orphan":
      return taskId ? `Orica 遗留任务 #${taskId.slice(-6)}` : "Orica 遗留工作树";
    case "external":
      return "外部工具工作树";
    case "manual":
      return "手动工作树";
  }
}

export function remoteAccessReason(wt: GitWorktreeView): string {
  if (wt.accessReason?.trim()) return wt.accessReason.trim();
  switch (wt.access) {
    case "missing":
      return "目录不存在或已被移走";
    case "permission":
      return "权限不足，无法读取";
    case "not_a_worktree":
      return "路径超出共享仓库工作树边界";
    default:
      return "可访问";
  }
}

export function remoteIsProtected(branch: string | null | undefined, protectedBranches?: readonly string[]): boolean {
  if (!branch) return false;
  const list = protectedBranches?.length ? protectedBranches : DEFAULT_PROTECTED_BRANCHES;
  return list.includes(branch);
}

export function remoteFilterWorktrees(worktrees: GitWorktreeView[], filter: RemoteWorktreeFilter): GitWorktreeView[] {
  switch (filter) {
    case "all":
      return worktrees;
    case "dirty":
      return worktrees.filter(
        (wt) => wt.access === "ok" && (wt.counts.staged > 0 || wt.counts.unstaged > 0 || wt.counts.untracked > 0)
      );
    case "unpushed":
      return worktrees.filter(
        (wt) => wt.access === "ok" && ((wt.counts.unpushed ?? 0) > 0 || (wt.upstream === null && Boolean(wt.branch)))
      );
    case "conflict":
      return worktrees.filter((wt) => wt.counts.conflict > 0 || wt.mergeInProgress);
    case "inaccessible":
      return worktrees.filter((wt) => wt.access !== "ok");
  }
}

export function remoteOrphanBranches(branches: GitBranchView[], filter: RemoteWorktreeFilter): GitBranchView[] {
  const orphans = branches.filter((b) => b.worktrees.length === 0);
  if (filter === "all") return orphans;
  if (filter === "unpushed") return orphans.filter((b) => (b.ahead ?? 0) > 0 || b.upstream === null);
  return [];
}

export interface RemoteFourPartError {
  what: string;
  scope: string;
  sideEffect: string;
  nextStep: string;
}

export function formatRemoteFourPartError(error: GitOperationError): RemoteFourPartError {
  switch (error.code) {
    case "PLAN_STALE":
      return {
        what: "目标仓库状态已变化，旧确认卡已作废",
        scope: error.message || "提交或工作区文件在确认期间发生变更",
        sideEffect: "未执行任何写操作，本地与远端无副作用",
        nextStep: "请点击「重新加载最新状态」生成新确认卡后再确认"
      };
    case "PLAN_EXPIRED":
    case "APPROVAL_EXPIRED":
      return {
        what: "计划或审批已过期",
        scope: error.message || "超出有效期",
        sideEffect: "未执行任何操作，无副作用",
        nextStep: "请刷新状态后重新发起确认"
      };
    case "REMOTE_WRITE_DISABLED":
      return {
        what: "远程 Git 写操作未开启",
        scope: "本机桌面端当前处于远程只读模式",
        sideEffect: "已阻断本次写操作，仓库零变化",
        nextStep: "请前往桌面端「设置 → 连接 → 权限」开启「允许远程 Git 写操作」"
      };
    case "PROJECT_OUT_OF_SCOPE":
      return {
        what: "无权访问此仓库",
        scope: "项目不在桌面端白名单（allowedProjects）授权范围内",
        sideEffect: "未读取也未执行任何操作",
        nextStep: "请切换至已授权项目"
      };
    case "PUSH_NOT_FAST_FORWARD":
      return {
        what: "远端拒绝非快进推送",
        scope: error.detail?.remoteOutput || error.message || "远端存在本地未包含的新提交",
        sideEffect: "未推送任何提交，未使用强制推送（--force 已禁用）",
        nextStep: "请先在桌面端同步远端提交后再试，或改推新分支"
      };
    case "PUSH_UNCERTAIN":
      return {
        what: "上次推送结果待核实（网络中断或超时）",
        scope: error.message || "未收到远端最终确认",
        sideEffect: "系统未重复执行推送",
        nextStep: "请点击「核对状态」查询远端最新引用后再决定"
      };
    case "HOOK_FAILED":
      return {
        what: "提交钩子失败",
        scope: error.message || "该工作树提交中止",
        sideEffect: "已保留暂存区与文件改动，不影响其他工作树",
        nextStep: "修复后可点击「仅重试失败项」重新预检"
      };
    case "BLOCKED_DIRTY":
      return {
        what: "目标工作树存在未提交改动，已阻断合并",
        scope: error.message || "目标工作树不干净",
        sideEffect: "未修改目标工作树或分支历史",
        nextStep: "请先提交目标工作树改动后再合并"
      };
    default:
      return {
        what: error.message || "Git 协同操作未完成",
        scope: `错误码：${error.code}`,
        sideEffect: "未自动重试或强推",
        nextStep: "请刷新仓库状态核对后再试"
      };
  }
}

export function remoteActionHeadline(action: GitAction, count: number): string {
  switch (action) {
    case "commit":
      return `将提交 · ${count} 个工作树（仅本地，不推送）`;
    case "merge":
      return "将本地合并（不推送至远端）";
    case "push":
      return `将推送至远端 · ${count} 个分支（禁用 --force）`;
    default:
      return "Git 协同操作计划";
  }
}

export function summarizeRemoteReceipt(receipt: GitOperationReceipt) {
  let done = 0;
  let failed = 0;
  let uncertain = 0;
  const retryable: GitOperationTargetReceipt[] = [];
  for (const t of receipt.targets) {
    if (t.status === "done") done++;
    else if (t.status === "failed") {
      failed++;
      if (t.retryable) retryable.push(t);
    } else if (t.status === "uncertain") uncertain++;
  }
  return {
    done,
    failed,
    uncertain,
    partialFailure: done > 0 && failed > 0,
    retryable,
    canReconcile: canReconcileOpState(receipt.state) || uncertain > 0,
    terminal: isTerminalOpState(receipt.state)
  };
}

/** 轻量判断用户输入是否为本地多分支 Git 写操作意图（供云端 /app#chat 展示只读引导） */
export function hasLocalGitWriteIntent(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  return /(?:提交|推送|合并|上传|丢弃|git\s+(?:commit|push|merge|rebase|reset)).*(?:分支|工作树|worktree|仓库|代码|main|master|origin)/i.test(s) ||
    /(?:分支|工作树|worktree|所有分支).*(?:提交|推送|合并|上传|丢弃)/i.test(s);
}

/* ------------------------------------------------------------------ */
/* Web 端模拟数据工厂（用于组件单测与完整状态机覆盖）                   */
/* ------------------------------------------------------------------ */

export function createMockRemoteCollabStatus(overrides?: Partial<CollabStatusResult>): CollabStatusResult {
  const now = Date.now();
  return {
    repo: {
      repoId: "repo_remote_001",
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
        headSha: "1111aaaa2222bbbb",
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
        source: "primary",
        access: "ok",
        isolated: false,
        upstream: "origin/main",
        counts: { staged: 1, unstaged: 1, untracked: 1, conflict: 0, committed: 0, unpushed: 0, behind: 0 },
        mergeInProgress: false,
        busy: false,
        checkedAt: now - 4_000,
        stale: false
      },
      {
        worktreePath: "/Users/dev/worktrees/codex-mobile",
        branch: "codex/remote-panel",
        headSha: "3333cccc4444dddd",
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
        source: "external",
        access: "ok",
        isolated: false,
        upstream: null,
        counts: { staged: 0, unstaged: 2, untracked: 1, conflict: 0, committed: 2, unpushed: null, behind: null },
        mergeInProgress: false,
        busy: false,
        checkedAt: now - 10_000,
        stale: false
      },
      {
        worktreePath: "/Users/dev/worktrees/missing-wt",
        branch: "deepseek/hotfix",
        headSha: "5555eeee6666ffff",
        detached: false,
        bare: false,
        locked: false,
        prunable: true,
        source: "external",
        access: "missing",
        accessReason: "目录不存在或已被移走",
        isolated: false,
        upstream: null,
        counts: { staged: 0, unstaged: 0, untracked: 0, conflict: 0, committed: 1, unpushed: null, behind: null },
        mergeInProgress: false,
        busy: false,
        checkedAt: now - 180_000,
        stale: true
      }
    ],
    branches: [
      {
        name: "main",
        sha: "1111aaaa2222bbbb",
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        worktrees: ["/Users/dev/ocira"],
        protected: true
      },
      {
        name: "codex/remote-panel",
        sha: "3333cccc4444dddd",
        upstream: null,
        ahead: null,
        behind: null,
        worktrees: ["/Users/dev/worktrees/codex-mobile"],
        protected: false,
        mergedInto: { main: false }
      },
      {
        name: "feat/no-wt-branch",
        sha: "7777aaaa8888bbbb",
        upstream: "origin/feat/no-wt-branch",
        ahead: 2,
        behind: 0,
        worktrees: [],
        protected: false,
        mergedInto: { main: false }
      }
    ],
    summary: {
      worktrees: 3,
      branches: 3,
      pendingTracked: 4,
      unpushedBranches: 2,
      conflicts: 0,
      inaccessible: 1
    },
    checkedAt: now,
    truncated: false,
    ...overrides
  };
}
