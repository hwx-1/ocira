/**
 * Git 集成契约（引擎 git.* RPC 的返回体）。
 * 提交 / 推送 / 创建 PR 都由用户显式触发；引擎侧只用 execFileSync 参数数组，绝不 force push。
 */

export interface GitFileChange {
  /** porcelain 两位状态码，如 " M"、"A "、"??" */
  status: string;
  path: string;
}

export interface GitStatusResult {
  repoRoot: string;
  branch: string;
  dirty: boolean;
  files: GitFileChange[];
  remoteUrl: string | null;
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
}
