/**
 * Git 协同统一错误分类（RFC-001 §3.3）。
 * - 所有 daemon 侧 Git 协同基础模块只抛 `GitCollabError`；
 * - 消息脱敏：不返回远端 URL 中的凭据与本机绝对路径堆叠；
 * - 分类只依赖 stderr/errno 文本，不修改任何 Git 状态。
 */
import {
  GIT_COLLAB_ERROR_CODES,
  GIT_PUSH_ERROR_PATTERNS,
  type GitCollabErrorCode,
  type GitOperationError
} from "@myagent/protocol-sdk";

const ERROR_CODE_SET = new Set<string>(GIT_COLLAB_ERROR_CODES);

export function isGitCollabErrorCode(value: unknown): value is GitCollabErrorCode {
  return typeof value === "string" && ERROR_CODE_SET.has(value);
}

/** Git 原生锁（index.lock / refs/**.lock）与「另一 Git 进程在运行」判定。 */
const GIT_LOCK_PATTERN = /\.lock['"]?\s*:|Unable to create .*\.lock|Another git process seems to be running/i;
const NOT_A_REPO_PATTERN = /not a git repository|not a git dir|must be run in a work tree/i;
const IDENTITY_PATTERN = /unable to auto-detect email address|empty ident name|please tell me who you are|author identity unknown|unable to auto-detect email|no email was given|no name was given|user\.email|user\.name/i;
const CONFLICT_PATTERN = /CONFLICT \(|automatic merge failed|fix conflicts|not possible to merge|would be overwritten by merge/i;
const DIRTY_PATTERN = /your local changes|untracked working tree files would be overwritten|cannot merge|please commit your changes or stash/i;
const HOOK_PATTERN = /pre-commit|commit-msg|prepare-commit-msg|pre-push|hook declined|hook.*failed/i;
const PERMISSION_PATTERN = /permission denied|EACCES|EPERM|operation not permitted/i;
const BRANCH_PATTERN = /not something we can merge|bad revision|unknown revision|ambiguous argument|not a valid object name|invalid ref/i;
const REMOTE_MISSING_PATTERN = /does not appear to be a git repository|could not read from remote repository|no such remote|does not have a remote/i;
const TIMEOUT_PATTERN = /ETIMEDOUT|ENETUNREACH|ECONNRESET|ECONNREFUSED|timed?\s?out|connection reset|early eof|unexpected disconnect/i;

export function isGitLockMessage(detail: string): boolean {
  return GIT_LOCK_PATTERN.test(detail);
}

/** 脱敏：去掉 URL 中的用户信息，仅保留首行并限长。 */
export function sanitizeGitDetail(input: string, maxLength = 240): string {
  const text = String(input ?? "");
  const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? "";
  return firstLine
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/g, "$1***@")
    .replace(/\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]+/g, "***")
    .replace(/\b(x-access-token:[^\s@]+)/gi, "***")
    .slice(0, maxLength);
}

export interface GitCollabErrorInit {
  /** 详细输出（可能含敏感信息）；只在内部使用，不随序列化返回 */
  detail?: string;
  approvalId?: string;
  paths?: string[];
  remoteOutput?: string;
  /** 是否可安全重试（默认按错误码推导） */
  retryable?: boolean;
  cause?: unknown;
}

const RETRYABLE_CODES = new Set<GitCollabErrorCode>(["GIT_LOCKED", "TARGET_BUSY", "INTERNAL", "PLAN_STALE", "PLAN_EXPIRED"]);

export class GitCollabError extends Error {
  readonly code: GitCollabErrorCode;
  readonly detail?: string;
  readonly approvalId?: string;
  readonly paths?: string[];
  readonly remoteOutput?: string;
  readonly retryable: boolean;

  constructor(code: GitCollabErrorCode, message: string, init: GitCollabErrorInit = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "GitCollabError";
    this.code = isGitCollabErrorCode(code) ? code : "INTERNAL";
    this.detail = init.detail;
    this.approvalId = init.approvalId;
    this.paths = init.paths;
    this.remoteOutput = init.remoteOutput;
    this.retryable = init.retryable ?? RETRYABLE_CODES.has(this.code);
  }

  /** 对外安全载荷：message 已脱敏，detail 仅保留路径/脱敏远端输出。 */
  toOperationError(): GitOperationError {
    const detail: NonNullable<GitOperationError["detail"]> = {};
    if (this.code === "APPROVAL_REQUIRED" && this.approvalId) detail.approvalId = this.approvalId;
    if (this.paths?.length) detail.paths = [...this.paths];
    if (this.remoteOutput) detail.remoteOutput = sanitizeGitDetail(this.remoteOutput, 400);
    return {
      code: this.code,
      message: sanitizeGitDetail(this.message || this.code),
      ...(Object.keys(detail).length ? { detail } : {})
    };
  }
}

export interface GitErrorContext {
  /** 正在执行的 git 参数（不含可执行文件名） */
  args?: readonly string[];
  cwd?: string;
}

function gitSubcommand(args: readonly string[] | undefined): string | undefined {
  if (!args) return undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-c" || arg === "-C" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace") {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return undefined;
}

function rawDetail(error: unknown): string {
  if (error && typeof error === "object") {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim()) return stderr;
    if (Buffer.isBuffer(stderr) && stderr.length > 0) return stderr.toString("utf8");
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout === "string" && stdout.trim()) return stdout;
    if (Buffer.isBuffer(stdout) && stdout.length > 0) return stdout.toString("utf8");
  }
  return error instanceof Error ? error.message : String(error ?? "");
}

function errnoCode(error: unknown): string | undefined {
  return error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
}

/**
 * 把任意 git/IO 失败归一为 `GitCollabError`。
 * `GitCollabError` 原样返回（保留服务端主动拒绝的语义）。
 */
export function classifyGitError(error: unknown, context: GitErrorContext = {}): GitCollabError {
  if (error instanceof GitCollabError) return error;
  const detail = rawDetail(error);
  const subcommand = gitSubcommand(context.args);
  const operation = subcommand === "push" ? "push" : subcommand === "commit" ? "commit" : subcommand === "merge" ? "merge" : "general";
  const errno = errnoCode(error);
  const safe = sanitizeGitDetail(detail);
  const make = (code: GitCollabErrorCode, message: string) =>
    new GitCollabError(code, message, { detail, cause: error });

  if (errno === "ENOENT") return make("INTERNAL", "找不到 Git 可执行文件，请检查 Git 安装和 PATH 设置");
  if (isGitLockMessage(detail)) return make("GIT_LOCKED", safe || "Git 锁被占用，请稍后重试");
  if (NOT_A_REPO_PATTERN.test(detail)) return make("NOT_A_REPO", "目录不是 Git 仓库或目录不存在");

  if (subcommand === "ls-remote") {
    if (GIT_PUSH_ERROR_PATTERNS.noPermission.test(detail)) return make("PUSH_NO_PERMISSION", "无法读取远端，请检查本机 Git 凭据与仓库权限");
    if (TIMEOUT_PATTERN.test(detail) || errno === "ETIMEDOUT") return make("REMOTE_NOT_FOUND", "读取远端超时或连接中断，请核对网络连接");
  }

  if (operation === "push" || /\[rejected\]|non-fast-forward|remote: /i.test(detail)) {
    if (GIT_PUSH_ERROR_PATTERNS.notFastForward.test(detail)) return make("PUSH_NOT_FAST_FORWARD", "远端拒绝非快进推送，请先同步或改推新分支（不会强制推送）");
    if (GIT_PUSH_ERROR_PATTERNS.noPermission.test(detail)) return make("PUSH_NO_PERMISSION", "远端鉴权或权限不足，请检查凭据与仓库权限");
    if (TIMEOUT_PATTERN.test(detail) || errno === "ETIMEDOUT" || errno === "ECONNRESET" || /timed out|SIGTERM/i.test(detail)) {
      return make("PUSH_UNCERTAIN", "推送结果无法判定（超时或网络中断），请先核对远端状态");
    }
    if (GIT_PUSH_ERROR_PATTERNS.rejectedOther.test(detail)) return make("PUSH_REJECTED_OTHER", safe || "远端拒绝了本次推送");
    if (REMOTE_MISSING_PATTERN.test(detail)) return make("REMOTE_NOT_FOUND", "指定远端不存在或不可读");
  }

  if (IDENTITY_PATTERN.test(detail)) return make("IDENTITY_MISSING", "Git 提交身份未配置，请先设置 user.name 与 user.email");
  if (HOOK_PATTERN.test(detail) && operation === "commit") return make("HOOK_FAILED", safe || "Git 钩子执行失败");
  if (CONFLICT_PATTERN.test(detail)) return make("CONFLICT_PRESENT", "存在未解决的合并冲突");
  if (DIRTY_PATTERN.test(detail)) return make("BLOCKED_DIRTY", "工作区存在未提交改动，已阻止本次操作");
  if (BRANCH_PATTERN.test(detail) || /pathspec .* did not match/i.test(detail)) return make("BRANCH_NOT_FOUND", "分支或修订不存在");
  if (PERMISSION_PATTERN.test(detail) || errno === "EACCES" || errno === "EPERM") {
    return make("WORKTREE_INACCESSIBLE", "路径不可访问或权限不足");
  }
  if (REMOTE_MISSING_PATTERN.test(detail)) return make("REMOTE_NOT_FOUND", "指定远端不存在或不可读");
  return make("INTERNAL", safe || "Git 操作失败");
}

/** 兼容现有调用方：任何异常 → GitOperationError 安全载荷。 */
export function toGitCollabError(error: unknown, context: GitErrorContext = {}): GitCollabError {
  return classifyGitError(error, context);
}

/**
 * 硬禁止项（RFC-001 §1.5 / §3.3）：在进程内参数数组进入 execFile 之前拒绝。
 * 这是新代码里唯一允许提到这些参数的位置，集中守卫便于测试与审计。
 */
const GLOBAL_OPTIONS_WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"]);

function splitCommand(args: readonly string[]): { command?: string; rest: string[] } {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (GLOBAL_OPTIONS_WITH_VALUE.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return { command: arg, rest: args.slice(i + 1) };
  }
  return { rest: [] };
}

export function assertSafeGitArgs(args: readonly string[]): void {
  const { command, rest } = splitCommand(args);
  if (!command) return;
  const hasForceFlag = rest.some(arg =>
    arg === "--force" || arg === "-f" || arg.startsWith("--force-with-lease") ||
    arg.startsWith("--force-if-includes"));
  if (command === "push") {
    if (hasForceFlag || rest.some(arg => arg === "--mirror" || arg === "--all" || arg === "--delete")) {
      throw new GitCollabError("REMOTE_FORCE_FORBIDDEN", "服务端拒绝强制/镜像/全量推送参数");
    }
    if (rest.some(arg => arg.startsWith("+") && arg.includes(":")) || rest.some(arg => /^\+refs\//.test(arg))) {
      throw new GitCollabError("REMOTE_FORCE_FORBIDDEN", "服务端拒绝强制 refspec（+refs/...）");
    }
    if (rest.some(arg => arg === "--repo" || arg === "--exec")) {
      throw new GitCollabError("REMOTE_FORCE_FORBIDDEN", "服务端拒绝可改写推送目标的参数");
    }
    return;
  }
  if (command === "reset" && rest.some(arg => arg === "--hard")) {
    throw new GitCollabError("INVALID_PARAMS", "服务端禁止 reset --hard");
  }
  if (command === "clean") {
    const dryRun = rest.some(arg => arg === "-n" || arg === "--dry-run");
    if (!dryRun) throw new GitCollabError("INVALID_PARAMS", "服务端禁止非干跑 clean");
  }
  if (command === "checkout" && rest.some(arg => arg === "--")) {
    throw new GitCollabError("INVALID_PARAMS", "服务端禁止 checkout 覆盖工作区路径（丢弃必须走 discard 计划与强确认）");
  }
  if (command === "branch" && rest.some(arg => arg === "-D" || arg === "--force" || /^-[a-zA-Z]*D/.test(arg))) {
    // RFC §9 允许唯一例外：临时集成分支清理（merge-executor 集中经 `assertTempBranchDeletion` 放行）。
    if (!isTempIntegrationBranchDeletion(rest)) {
      throw new GitCollabError("INVALID_PARAMS", "服务端禁止未经确认的 branch -D");
    }
  }
  if (command === "worktree" && rest[0] === "remove" && hasForceFlag) {
    throw new GitCollabError("INVALID_PARAMS", "服务端禁止 worktree remove --force");
  }
}

/** 临时集成分支删除允许名单：仅 `branch -D orica/integ/<12位>`。 */
function isTempIntegrationBranchDeletion(rest: readonly string[]): boolean {
  const args = rest.filter(arg => arg !== "-D" && arg !== "--delete");
  return args.length === 1 && /^orica\/integ\/[a-f0-9]{12}$/.test(args[0]!);
}
