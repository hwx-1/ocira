/**
 * 跨编辑器 Git 协同管理契约（RFC-001 / docs/git-collaboration-rfc.md §2、§3）。
 *
 * 阶段 0 冻结内容：类型、错误码、RPC 参数 schema、方法名清单、第二确认令牌派生前缀。
 * 服务端负责全部指纹计算、权限判定与执行；前端仅消费这些类型与计划/回执，不推导指纹。
 */
import { z } from "zod";

/* ------------------------------------------------------------------ */
/* 基础枚举                                                            */
/* ------------------------------------------------------------------ */

export const GitActionSchema = z.enum(["commit", "merge", "push", "discard", "integrate"]);
export type GitAction = z.infer<typeof GitActionSchema>;

export const WorktreeSourceSchema = z.enum(["primary", "orica_task", "orica_orphan", "external", "manual"]);
export type WorktreeSource = z.infer<typeof WorktreeSourceSchema>;

export const AccessStateSchema = z.enum(["ok", "missing", "permission", "not_a_worktree"]);
export type AccessState = z.infer<typeof AccessStateSchema>;

export const OpStateSchema = z.enum(["planned", "approved", "executing", "done", "failed", "uncertain", "aborted"]);
export type OpState = z.infer<typeof OpStateSchema>;

export const TargetStatusSchema = z.enum(["done", "failed", "skipped", "uncertain", "not_run"]);
export type TargetStatus = z.infer<typeof TargetStatusSchema>;

export const ExecutionOriginSchema = z.enum(["desktop", "remote", "bot", "nlq"]);
export type ExecutionOrigin = z.infer<typeof ExecutionOriginSchema>;

export const IsolatedReasonSchema = z.enum(["tmpdir", "unregistered_root", "container_prefix"]);
export type IsolatedReason = z.infer<typeof IsolatedReasonSchema>;

/* ------------------------------------------------------------------ */
/* 错误码（§3.3 表格全集 40 项，冻结）                                   */
/* ------------------------------------------------------------------ */

export const GIT_COLLAB_ERROR_CODES = [
  "INVALID_PARAMS",
  "NOT_A_REPO",
  "REPO_NOT_REGISTERED",
  "PROJECT_OUT_OF_SCOPE",
  "REMOTE_WRITE_DISABLED",
  "ISOLATED_REPO",
  "WORKTREE_INACCESSIBLE",
  "NOT_A_WORKTREE",
  "PLAN_EXPIRED",
  "PLAN_STALE",
  "PATH_NOT_IN_PLAN",
  "APPROVAL_REQUIRED",
  "APPROVAL_EXPIRED",
  "APPROVAL_SCOPE_MISMATCH",
  "SECOND_CONFIRM_REQUIRED",
  "CONFLICT_PRESENT",
  "IDENTITY_MISSING",
  "COMMIT_MESSAGE_EMPTY",
  "NOTHING_TO_COMMIT",
  "HOOK_FAILED",
  "GIT_LOCKED",
  "TARGET_BUSY",
  "BLOCKED_DIRTY",
  "NO_TARGET_WORKTREE",
  "ALREADY_MERGED",
  "CROSS_REPO_REF",
  "MERGE_CONFLICT_ABORTED",
  "MERGE_ABORT_FAILED",
  "MERGE_IN_PROGRESS",
  "REMOTE_NOT_FOUND",
  "BRANCH_NOT_FOUND",
  "PUSH_NOT_FAST_FORWARD",
  "PUSH_NO_PERMISSION",
  "PUSH_REJECTED_OTHER",
  "PUSH_UNCERTAIN",
  "OPERATION_NOT_FOUND",
  "OPERATION_STATE_INVALID",
  "REMOTE_FORCE_FORBIDDEN",
  "UNSUPPORTED_BY_SOURCE",
  "INTERNAL"
] as const;
export type GitCollabErrorCode = (typeof GIT_COLLAB_ERROR_CODES)[number];

/** 远端 push 失败分类仅依赖脱敏后的 stderr 文本，集中在此避免多处口径漂移。 */
export const GIT_PUSH_ERROR_PATTERNS: Readonly<Record<"notFastForward" | "noPermission" | "rejectedOther" | "uncertain", RegExp>> = {
  notFastForward: /non-fast-forward|fetch first|\[rejected\][^\n]*\(non-fast-forward\)|stale info|remote contains work that you do not have/i,
  noPermission: /permission denied|authentication failed|could not read username|could not read password|terminal prompts disabled|returned error:\s*403|403 forbidden|access denied/i,
  rejectedOther: /\[rejected\]|remote rejected|protected branch|pre-receive hook declined|pull request/i,
  uncertain: /timed?\s?out|ENETUNREACH|ECONNRESET|ETIMEDOUT|ECONNREFUSED|connection reset|unexpected disconnect|early eof|broken pipe/i
};

/** 计划有效期：10 分钟（§2.1 `expiresAt = createdAt + 10min`）。 */
export const GIT_PLAN_TTL_MS = 10 * 60_000;
/** 审批在批准时刻后的有效期（§4.6）。 */
export const GIT_APPROVAL_TTL_MS = 5 * 60_000;
/** 受保护分支默认值（settings.git.protectedBranches）。 */
export const DEFAULT_PROTECTED_BRANCHES: readonly string[] = ["main", "master"];
/** 临时集成分支前缀（§4.2）。 */
export const TEMP_INTEGRATION_BRANCH_PREFIX = "orica/integ/";
/** 临时集成工作树目录名（位于 commonDir 下，§4.2）。 */
export const TEMP_INTEGRATION_WORKTREE_DIR = "myagent-integ";
/** 第二确认令牌派生前缀（§3.2）。 */
export const SECOND_CONFIRM_PREFIX = "confirm2:";

/* ------------------------------------------------------------------ */
/* 仓库身份与只读视图（§2）                                             */
/* ------------------------------------------------------------------ */

export interface GitRepoIdentity {
  /** repo_<16hex>，sha256(realpath(commonDir)).slice(0,16) */
  repoId: string;
  /** realpath 后的 git-common-dir */
  commonDir: string;
  /** realpath 后的主工作树根（bare 仓库为 commonDir） */
  primaryWorktree: string;
  /** 项目名或目录名（仅展示） */
  name: string;
  /** true = 只读，写操作一律拒绝（ISOLATED_REPO） */
  isolated: boolean;
  isolatedReason?: IsolatedReason;
  protectedBranches: string[];
}

export interface GitWorktreeCounts {
  staged: number;
  /** 已跟踪、未暂存的改动数 */
  unstaged: number;
  /** 未跟踪且未被 .gitignore 覆盖（不计入 unstaged） */
  untracked: number;
  /** 未合并路径（UU/AA/DD 等） */
  conflict: number;
  /** 相对 baseRef 的新提交数；无基准为 null（不猜） */
  committed: number | null;
  /** ahead；无 upstream 必须为 null，前端显示「未设上游」 */
  unpushed: number | null;
  behind: number | null;
}

export interface GitWorktreeView {
  /** realpath */
  worktreePath: string;
  /** detached 时 null */
  branch: string | null;
  headSha: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  source: WorktreeSource;
  taskId?: string;
  taskTitle?: string;
  baseRef?: string;
  access: AccessState;
  accessReason?: string;
  isolated: boolean;
  upstream: string | null;
  counts: GitWorktreeCounts;
  /** MERGE_HEAD 存在 */
  mergeInProgress: boolean;
  /** 存在本进程执行中的 git_operations 目标 */
  busy: boolean;
  checkedAt: number;
  /** 本次刷新失败，沿用上次快照 */
  stale: boolean;
}

export interface GitBranchView {
  name: string;
  sha: string;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  /** 占用该分支的工作树路径；空 = 无工作树分支 */
  worktrees: string[];
  protected: boolean;
  taskId?: string;
  /** 仅合并预检时按目标分支填充 */
  mergedInto?: Record<string, boolean>;
}

export interface CollabStatusResult {
  repo: GitRepoIdentity;
  worktrees: GitWorktreeView[];
  branches: GitBranchView[];
  summary: {
    worktrees: number;
    branches: number;
    pendingTracked: number;
    unpushedBranches: number;
    conflicts: number;
    inaccessible: number;
  };
  checkedAt: number;
  truncated: boolean;
}

export interface CollabBranchesResult {
  repoId: string;
  branches: GitBranchView[];
  /** 检测到同名独立克隆时的提示（不列其分支为可合并对象） */
  crossCloneHint?: string;
  checkedAt: number;
}

export interface CollabWorktreesResult {
  repo: GitRepoIdentity;
  worktrees: GitWorktreeView[];
  checkedAt: number;
  truncated: boolean;
}

/* ------------------------------------------------------------------ */
/* 计划模型（§2.1，确认卡数据源）                                       */
/* ------------------------------------------------------------------ */

export interface GitPlanError {
  code: GitCollabErrorCode;
  message: string;
  detail?: { paths?: string[]; remoteOutput?: string; approvalId?: string };
}

export const GitPlanFileGroupSchema = z.enum(["modified", "staged", "untracked", "conflict"]);
export type GitPlanFileGroup = z.infer<typeof GitPlanFileGroupSchema>;

export interface GitPlanFile {
  /** 仓库相对路径，必须经 normalizeRepoPath */
  path: string;
  group: GitPlanFileGroup;
  /** 默认：modified/staged=true，untracked=false */
  selected: boolean;
  additions?: number;
  deletions?: number;
  binary?: boolean;
}

export interface GitCommitTargetPlan {
  /** sha256(worktreePath + "\0" + branch).slice(0,16) */
  targetKey: string;
  worktreePath: string;
  branch: string;
  source: WorktreeSource;
  headSha: string;
  /** sha256(git ls-files --stage 输出) */
  indexDigest: string;
  files: GitPlanFile[];
  /** Includes HEAD, index, eligible disk contents and upstream, independent of the message. */
  snapshotFingerprint?: string;
  /** Per-worktree text is sealed into this target's fingerprint. */
  message?: string;
  fingerprint: string;
  /** source=external 时为 true（PRD Q6） */
  requiresSecondConfirm: boolean;
  /** 由 fingerprint 派生：sha256("confirm2:" + fingerprint)，服务端重算比对 */
  secondConfirmToken?: string;
  blockReason?: GitPlanError;
}

export interface GitMergePlan {
  targetKey: string;
  repoId: string;
  sourceBranch: string;
  sourceSha: string;
  targetBranch: string;
  targetSha: string;
  /** 目标分支无工作树时按 §7.3 处理 */
  targetWorktreePath: string | null;
  strategy: "merge-no-ff" | "temp-integration-branch";
  commits: Array<{ sha: string; subject: string }>;
  changedFiles: number;
  /** true → blockReason=ALREADY_MERGED */
  alreadyMerged: boolean;
  /** merge-tree --write-tree 预检结果 */
  conflicts: string[];
  wouldConflict: boolean;
  targetProtected: boolean;
  targetDirty: boolean;
  /** targetProtected || wouldConflict */
  requiresSecondConfirm: boolean;
  fingerprint: string;
  secondConfirmToken?: string;
  blockReason?: GitPlanError;
}

export interface GitPushPlan {
  targetKey: string;
  repoId: string;
  /** 显式解析后的远端名，不接受空值默认盲推 */
  remote: string;
  localBranch: string;
  localSha: string;
  remoteBranch: string;
  remoteExists: boolean;
  createsRemoteBranch: boolean;
  setUpstream: boolean;
  /** ls-remote 快照 */
  beforeRemoteSha: string | null;
  /** 远端不可达/超时导致 beforeRemoteSha 未能核实时为 true */
  remoteUnverified?: boolean;
  commits: Array<{ sha: string; subject: string }>;
  targetProtected: boolean;
  /** targetProtected || createsRemoteBranch */
  requiresSecondConfirm: boolean;
  fingerprint: string;
  secondConfirmToken?: string;
  blockReason?: GitPlanError;
}

export interface GitDiscardPlan {
  targetKey: string;
  repoId: string;
  worktreePath: string;
  branch: string;
  /** 已跟踪将被恢复的文件 */
  trackedRestore: string[];
  /** 未跟踪将被永久删除的文件（不递归目录） */
  untrackedDelete: string[];
  indexDigest: string;
  irreversible: true;
  fingerprint: string;
  secondConfirmToken?: string;
  blockReason?: GitPlanError;
}

export type GitOperationTargetPlan = GitCommitTargetPlan | GitMergePlan | GitPushPlan | GitDiscardPlan;

export interface GitPlanExclusion {
  kind: "worktree" | "branch" | "untracked" | "remote";
  label: string;
  reason: string;
}

export interface GitPlanClarification {
  reason: "multiple_repos" | "ambiguous_scope" | "target_missing" | "target_inaccessible";
  candidates: Array<{ repoId: string; label: string }>;
}

export interface GitOperationPlan {
  /** sha256(action + fingerprint + targets + message/options) */
  planId: string;
  /** Issued by the daemon for the complete ordered set, even when executing a subset. */
  planFingerprint?: string;
  action: GitAction;
  repo: GitRepoIdentity;
  createdAt: number;
  /** createdAt + 10min；过期执行返回 PLAN_EXPIRED */
  expiresAt: number;
  targets: GitOperationTargetPlan[];
  excludes: GitPlanExclusion[];
  /** 提交用 */
  message?: string;
  effects: {
    touchesWorktree: boolean;
    createsCommit: boolean;
    leavesMachine: boolean;
    reversible: boolean;
  };
  requiresSecondConfirm: boolean;
  needsClarification?: GitPlanClarification;
}

/* ------------------------------------------------------------------ */
/* 回执模型（§2.2）                                                     */
/* ------------------------------------------------------------------ */

export interface GitOperationError {
  code: GitCollabErrorCode;
  /** 脱敏后的首行；不返回远端凭据/URL 中的用户信息 */
  message: string;
  detail?: { paths?: string[]; remoteOutput?: string; approvalId?: string };
}

export interface GitOperationTargetReceipt {
  targetKey: string;
  worktreePath?: string;
  branch?: string;
  status: TargetStatus;
  beforeSha?: string;
  afterSha?: string;
  files?: number;
  pushedCommits?: number;
  via?: "manual" | "task_transaction" | "temp_integration";
  error?: GitOperationError;
  retryable: boolean;
  /** 临时工作树/分支清理未完成时保留提示（§5.2/5.3） */
  cleanupPending?: boolean;
}

export interface GitOperationReceipt {
  /** 计划阶段为 null；execute 产生 */
  operationId: string | null;
  planId: string;
  action: GitAction;
  state: OpState;
  targets: GitOperationTargetReceipt[];
  startedAt: number;
  finishedAt?: number;
  /** 幂等命中已有回执时为 true */
  replayed?: boolean;
}

export interface GitOperationRecordView {
  id: string;
  planId: string;
  repoId: string;
  action: GitAction;
  state: OpState;
  planFingerprint: string;
  approvalId?: string | null;
  origin: ExecutionOrigin;
  taskId?: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number | null;
}

export interface CollabOperationResult {
  operation: {
    id: string;
    action: GitAction;
    state: OpState;
    planFingerprint: string;
    request: unknown;
    createdAt: number;
    updatedAt: number;
    finishedAt: number | null;
  };
  targets: GitOperationTargetReceipt[];
}

/* ------------------------------------------------------------------ */
/* 事件（§3.4）                                                        */
/* ------------------------------------------------------------------ */

export type GitChangedKind = "stage" | "unstage" | "commit" | "push" | "merge" | "discard" | (string & {});

export interface GitChangedEvent {
  type?: "git.changed";
  cwd: string;
  kind: GitChangedKind;
}

export interface CollabChangedEvent {
  type?: "collab.changed";
  repoId: string;
  cwd: string;
  reason: "refresh" | "worktree_added" | "worktree_removed" | "operation";
  operationId?: string;
  at: number;
}

export interface GitOperationEvent {
  type?: "git.operation";
  operationId: string;
  repoId: string;
  action: GitAction;
  state: OpState;
  targetKey?: string;
  status?: TargetStatus;
  errorCode?: GitCollabErrorCode;
  at: number;
}

/* ------------------------------------------------------------------ */
/* RPC 通用响应包裹                                                     */
/* ------------------------------------------------------------------ */

export type GitCollabResponse<T> = { ok: true; result: T } | { ok: false; error: GitOperationError };

/* ------------------------------------------------------------------ */
/* RPC 方法名清单（阶段 0 登记；rpc.ts 无集中方法表，冻结在此）            */
/* ------------------------------------------------------------------ */

export const GIT_COLLAB_RPC_METHODS = {
  status: "collab.status",
  worktrees: "collab.worktrees",
  branches: "collab.branches",
  plan: "collab.plan",
  operation: "collab.operation",
  reconcile: "collab.reconcile",
  commitExecute: "git.commitExecute",
  mergePlan: "git.mergePlan",
  mergeExecute: "git.mergeExecute",
  pushPlan: "git.pushPlan",
  pushExecute: "git.pushExecute",
  discardPlan: "git.discardPlan",
  discardExecute: "git.discardExecute",
  approvalCancel: "git.approvalCancel"
} as const;

export type GitCollabRpcMethod = (typeof GIT_COLLAB_RPC_METHODS)[keyof typeof GIT_COLLAB_RPC_METHODS];

/** 只读方法（远端只读白名单候补；不改写任何 Git 状态） */
export const GIT_COLLAB_READ_METHODS: readonly GitCollabRpcMethod[] = [
  GIT_COLLAB_RPC_METHODS.status,
  GIT_COLLAB_RPC_METHODS.worktrees,
  GIT_COLLAB_RPC_METHODS.branches,
  GIT_COLLAB_RPC_METHODS.plan,
  GIT_COLLAB_RPC_METHODS.operation,
  GIT_COLLAB_RPC_METHODS.mergePlan,
  GIT_COLLAB_RPC_METHODS.pushPlan,
  GIT_COLLAB_RPC_METHODS.discardPlan
];

/** 写方法（远端需 allowGitWrite && allowDispatch + 每次 approvalId；discardExecute 永不对远端开放） */
export const GIT_COLLAB_WRITE_METHODS: readonly GitCollabRpcMethod[] = [
  GIT_COLLAB_RPC_METHODS.commitExecute,
  GIT_COLLAB_RPC_METHODS.mergeExecute,
  GIT_COLLAB_RPC_METHODS.pushExecute,
  GIT_COLLAB_RPC_METHODS.discardExecute
];

/** 仅本机方法（远端白名单永不含） */
export const GIT_COLLAB_LOCAL_ONLY_METHODS: readonly GitCollabRpcMethod[] = [
  GIT_COLLAB_RPC_METHODS.discardExecute
];

/* ------------------------------------------------------------------ */
/* RPC 参数 schema（§3.2）                                             */
/* ------------------------------------------------------------------ */

/** 仓库相对路径：拒绝绝对路径、`..` 逃逸、NUL、反斜杠绕过（Git 路径统一用 /） */
export const RepoRelativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(value => !value.includes("\0"), { message: "路径不得包含 NUL" })
  .refine(value => !value.includes("\\"), { message: "Git 仓库相对路径统一使用 /" })
  .refine(value => !value.startsWith("/") && !/^[a-zA-Z]:\//.test(value), { message: "不得为绝对路径" })
  .refine(value => {
    const segments = value.split("/");
    return !segments.some(segment => segment === "..");
  }, { message: "路径不得越出仓库" })
  .refine(value => value.split("/").every(segment => segment !== "" && segment !== "."), { message: "路径需规范化" });

export const CollabStatusParamsSchema = z.object({
  cwd: z.string().min(1),
  refreshToken: z.string().max(200).optional(),
  includeBranches: z.boolean().optional()
});
export type CollabStatusParams = z.infer<typeof CollabStatusParamsSchema>;

export const CollabWorktreesParamsSchema = z.object({ cwd: z.string().min(1) });
export type CollabWorktreesParams = z.infer<typeof CollabWorktreesParamsSchema>;

export const CollabBranchesParamsSchema = z.object({ cwd: z.string().min(1) });
export type CollabBranchesParams = z.infer<typeof CollabBranchesParamsSchema>;

export const GitPlanIntentSchema = z.object({
  action: z.enum(["status", "commit", "merge", "push", "discard"]),
  targets: z.array(z.object({ worktreePath: z.string().min(1).optional(), branch: z.string().min(1).optional(), message: z.string().max(8000).optional() })).optional(),
  targetBranches: z.array(z.string().min(1)).optional(),
  includeUntracked: z.boolean().optional(),
  message: z.string().max(8000).optional(),
  sourceBranch: z.string().min(1).optional(),
  targetBranch: z.string().min(1).optional(),
  remote: z.string().min(1).optional(),
  setUpstream: z.boolean().optional(),
  allowTempIntegration: z.boolean().optional()
});
export type GitPlanIntent = z.infer<typeof GitPlanIntentSchema>;

export const CollabPlanParamsSchema = z.object({
  cwd: z.string().min(1).optional(),
  projectPath: z.string().min(1).optional(),
  intent: GitPlanIntentSchema
});
export type CollabPlanParams = z.infer<typeof CollabPlanParamsSchema>;

export const GitMergePlanParamsSchema = z.object({
  cwd: z.string().min(1),
  sourceBranch: z.string().min(1),
  targetBranch: z.string().min(1),
  allowTempIntegration: z.boolean().optional()
});
export type GitMergePlanParams = z.infer<typeof GitMergePlanParamsSchema>;

export const GitPushPlanParamsSchema = z.object({
  cwd: z.string().min(1),
  branch: z.string().min(1).optional(),
  remote: z.string().min(1).optional(),
  setUpstream: z.boolean().optional()
});
export type GitPushPlanParams = z.infer<typeof GitPushPlanParamsSchema>;

export const GitDiscardPlanParamsSchema = z.object({
  cwd: z.string().min(1),
  worktreePath: z.string().min(1),
  paths: z.array(RepoRelativePathSchema).optional(),
  all: z.boolean().optional()
});
export type GitDiscardPlanParams = z.infer<typeof GitDiscardPlanParamsSchema>;

export const GitCommitExecuteParamsSchema = z.object({
  planId: z.string().min(1),
  planFingerprint: z.string().min(1),
  targets: z.array(z.object({ targetKey: z.string().min(1), paths: z.array(RepoRelativePathSchema).optional() })).min(1),
  message: z.string().max(8000).optional(),
  approvalId: z.string().min(1).optional(),
  confirmToken: z.string().min(1).optional(),
  origin: ExecutionOriginSchema,
  taskId: z.string().min(1).optional(),
  botId: z.string().min(1).optional()
});
export type GitCommitExecuteParams = z.infer<typeof GitCommitExecuteParamsSchema>;

export const GitTargetExecuteParamsSchema = z.object({
  planId: z.string().min(1),
  planFingerprint: z.string().min(1),
  targetKey: z.string().min(1),
  approvalId: z.string().min(1).optional(),
  confirmToken: z.string().min(1).optional(),
  origin: ExecutionOriginSchema,
  taskId: z.string().min(1).optional(),
  botId: z.string().min(1).optional()
});
export type GitTargetExecuteParams = z.infer<typeof GitTargetExecuteParamsSchema>;

export const CollabOperationParamsSchema = z.object({ operationId: z.string().min(1) });
export type CollabOperationParams = z.infer<typeof CollabOperationParamsSchema>;

export const CollabReconcileParamsSchema = z.object({
  operationId: z.string().min(1),
  expectedPlanFingerprint: z.string().min(1).optional()
});
export type CollabReconcileParams = z.infer<typeof CollabReconcileParamsSchema>;

export const GitApprovalCancelParamsSchema = z
  .object({
    approvalId: z.string().min(1).optional(),
    operationId: z.string().min(1).optional()
  })
  .refine(value => Boolean(value.approvalId) !== Boolean(value.operationId), {
    message: "approvalId 与 operationId 必须且只能提供一个"
  });
export type GitApprovalCancelParams = z.infer<typeof GitApprovalCancelParamsSchema>;

export const GitApprovalCancelResultSchema = z.object({ cancelled: z.boolean() });
export type GitApprovalCancelResult = z.infer<typeof GitApprovalCancelResultSchema>;

/* ------------------------------------------------------------------ */
/* 状态机查询                                                          */
/* ------------------------------------------------------------------ */

const OP_STATE_TRANSITIONS: Readonly<Record<OpState, readonly OpState[]>> = {
  planned: ["approved", "executing", "aborted"],
  approved: ["executing", "aborted"],
  executing: ["done", "failed", "uncertain", "aborted"],
  done: [],
  failed: [],
  uncertain: ["done", "uncertain"],
  aborted: []
};

export function isTerminalOpState(state: OpState): boolean {
  return state === "done" || state === "failed" || state === "aborted";
}

export function canTransitionOpState(from: OpState, to: OpState): boolean {
  return OP_STATE_TRANSITIONS[from].includes(to);
}

/** 幂等命中：终态/执行中/不确定态回放已有回执，不再执行 Git */
export function isReplayableOpState(state: OpState): boolean {
  return state !== "planned" && state !== "approved";
}

export function canReconcileOpState(state: OpState): boolean {
  return state === "uncertain";
}
