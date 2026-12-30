/**
 * Git 集成契约（引擎 git.* RPC 的返回体）。
 * 提交 / 推送 / 创建 PR 都由用户显式触发；引擎侧只用 execFileSync 参数数组，绝不 force push。
 */

export type GitFileStatusCode = "M" | "A" | "D" | "R" | "C" | "U" | "?" | "!" | "X";

export interface GitFileChange {
  /** porcelain 两位状态码，如 " M"、"A "、"??" */
  status: string;
  path: string;
  /** 暂存区（X 列）与工作区（Y 列）状态；未跟踪为 "?" */
  indexStatus?: GitFileStatusCode | string;
  worktreeStatus?: GitFileStatusCode | string;
  /** 重命名/复制前的路径 */
  oldPath?: string;
  /** 是否已有暂存内容；同一文件可能同时有暂存与未暂存改动 */
  staged?: boolean;
  /** 工作区是否还有未暂存改动 */
  unstaged?: boolean;
  untracked?: boolean;
  conflict?: boolean;
  additions?: number;
  deletions?: number;
  binary?: boolean;
  /** Read-only change hint for refreshing diffs and review marks. Never authorizes a mutation. */
  reviewVersion?: string;
  /** 单文件统计超过上限，数字可能不完整 */
  truncated?: boolean;
}

export interface GitStatusResult {
  repoRoot: string;
  branch: string;
  dirty: boolean;
  files: GitFileChange[];
  remoteUrl: string | null;
  /** 上游分支与领先/落后数量；没有 upstream 时为 null */
  upstream?: string | null;
  ahead?: number;
  behind?: number;
  headSha?: string | null;
  /** 仓库还没有任何提交 */
  unborn?: boolean;
  truncated?: boolean;
}

/**
 * 变更读取范围：
 * - working：HEAD → 工作区（含已暂存与未暂存；无 HEAD 时为空树 → 工作区）
 * - staged：HEAD → index
 * - unstaged：index → 工作区，含未跟踪文件
 * - commit：首个父提交 → 指定提交（初始提交相对空树）
 * - branch：指定基准分支 → 待审分支，不含本地脏文件
 * - turn：同一任务最近一轮的前后快照
 * - base：显式基线 → 工作区，用于 worktree 相对任务基线
 */
export type GitDiffScope = "working" | "unstaged" | "staged" | "commit" | "branch" | "turn" | "base";

export interface GitReviewRange {
  scope: GitDiffScope;
  baseRef?: string;
  headRef?: string;
  taskId?: string;
  /** Pin the list and each file to the same completed attempt. */
  turnId?: string;
}

export interface GitReviewTargets {
  branch: string;
  upstream: string | null;
  branches: { ref: string; name: string; sha: string; remote: boolean }[];
  commits: { sha: string; subject: string; timestamp: number }[];
  truncated?: boolean;
}

export interface GitChangesResult {
  repoRoot: string;
  branch: string;
  baseRef?: string;
  headRef?: string;
  turnId?: string;
  round?: number;
  scope: GitDiffScope;
  files: GitFileChange[];
  totalAdditions: number;
  totalDeletions: number;
  generatedAt: number;
  truncated?: boolean;
}

export interface GitFileDiffResult {
  repoRoot: string;
  /** Working view only. Identifies the exact HEAD, index entry and file bytes reviewed. */
  discardVersion?: string;
  path: string;
  oldPath?: string;
  status: string;
  indexStatus?: string;
  worktreeStatus?: string;
  scope: GitDiffScope;
  baseRef?: string;
  /** 旧侧/新侧完整文本（受大小限制）；二进制或超大文件为空 */
  oldText: string;
  newText: string;
  /** 单文件 unified patch，供批注解析与兜底展示 */
  patch: string;
  binary: boolean;
  truncated: boolean;
  additions: number;
  deletions: number;
  oldLineCount: number;
  newLineCount: number;
}

export interface GitPathOperationParams {
  cwd: string;
  /** Reject a single-file discard if anything changed since it was displayed. */
  expectedVersion?: string;
  /** 仓库相对路径；all=true 时可省略 */
  paths?: string[];
  all?: boolean;
}

export interface GitPathOperationResult {
  ok: boolean;
  affected: string[];
  status: GitStatusResult;
}

export interface GitCommitResult {
  committed: boolean;
  sha: string;
  branch: string;
  files: number;
}

export interface GitPushResult {
  pushed: boolean;
  branch: string;
  output: string;
}

export interface GitCommitMessageResult {
  message: string;
  /** 实际使用的模型通道 */
  model: string;
}

export interface PrDraftResult {
  title: string;
  body: string;
  base: string;
  model: string;
}

export interface PrCheck {
  name: string;
  state: string;
  conclusion: string | null;
  url?: string;
  failed: boolean;
}

export interface PrComment {
  author: string;
  body: string;
  path?: string;
  line?: number;
  url?: string;
}

export interface PrStatusResult {
  /** Local desktop only. Binds the dialog to the branch and merge preference it displayed. */
  preview?: { branch: string; head: string | null; autoMerge: boolean; version: string };
  /** gh CLI 是否可用 */
  available: boolean;
  /** 不可用或当前分支没有 PR 时的说明 */
  reason?: string;
  pr: { number: number; title: string; url: string; state: string; isDraft: boolean; head: string; base: string } | null;
  checks: PrCheck[];
  /** 行级评审意见（REST API） */
  reviewComments: PrComment[];
  /** PR 下的普通评论 */
  comments: PrComment[];
  failing: number;
}

export interface PrCreateResult {
  url: string;
  number: number;
  autoMerge?: boolean;
  autoMergeError?: string;
}
