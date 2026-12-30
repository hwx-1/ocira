/**
 * 统一 Git 执行适配器（RFC-001 §1.5、§9）。
 * - 只用 execFileSync 参数数组，绝不拼 shell 字符串；
 * - 进入执行前统一走 `assertSafeGitArgs` 硬禁止守卫；
 * - 失败统一经 `classifyGitError` 归一为 `GitCollabError`；调用方可选择不抛错拿结果。
 */
import { execFileSync } from "node:child_process";
import { assertSafeGitArgs, classifyGitError, GitCollabError } from "./errors.js";

export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const PUSH_GIT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

export interface GitExecOptions {
  /** 超时毫秒（默认 30s；推送请传 120s） */
  timeoutMs?: number;
  /** 追加/覆盖环境变量；默认合并 LC_ALL=C 以保证 stderr 可分类 */
  env?: NodeJS.ProcessEnv;
  /** 写入 stdin 的输入 */
  input?: string | Buffer;
  /** 最大 stdout/stderr 缓冲（字节） */
  maxBuffer?: number;
  /** 为 true 时不 trim stdout（porcelain 输出前导空格有意义） */
  raw?: boolean;
}

interface SpawnOutcome {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: unknown;
}

function spawnGit(cwd: string, args: readonly string[], options: GitExecOptions): SpawnOutcome {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", ...options.env };
  try {
    const stdout = execFileSync("git", [...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
      input: options.input,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"]
    });
    return { ok: true, stdout: options.raw ? stdout : stdout.trim(), stderr: "" };
  } catch (error) {
    const stdoutRaw = (error as { stdout?: string | Buffer }).stdout;
    const stderrRaw = (error as { stderr?: string | Buffer }).stderr;
    return {
      ok: false,
      stdout: stdoutRaw === undefined ? "" : String(stdoutRaw),
      stderr: stderrRaw === undefined ? "" : String(stderrRaw),
      error
    };
  }
}

/** 执行 git 并返回结果；失败抛 `GitCollabError`（已分类、已脱敏）。 */
export function runGit(cwd: string, args: readonly string[], options: GitExecOptions = {}): string {
  assertSafeGitArgs(args);
  const outcome = spawnGit(cwd, args, options);
  if (outcome.ok) return outcome.stdout;
  throw classifyGitError(outcome.error, { args, cwd });
}

export type GitExecResult =
  | { ok: true; stdout: string; stderr: string }
  | { ok: false; error: GitCollabError; stdout: string; stderr: string };

/** 执行 git 但不抛错：把失败归一为 `error`，用于可降级路径（如 ls-remote 预检）。 */
export function runGitResult(cwd: string, args: readonly string[], options: GitExecOptions = {}): GitExecResult {
  try {
    assertSafeGitArgs(args);
  } catch (error) {
    const normalized = classifyGitError(error, { args, cwd });
    return { ok: false, error: normalized, stdout: "", stderr: normalized.message };
  }
  const outcome = spawnGit(cwd, args, options);
  if (outcome.ok) return { ok: true, stdout: outcome.stdout, stderr: outcome.stderr };
  return {
    ok: false,
    error: classifyGitError(outcome.error, { args, cwd }),
    stdout: outcome.stdout,
    stderr: outcome.stderr
  };
}

/** 兼容既有风格：trim 后的 stdout。 */
export function runGitTrimmed(cwd: string, args: readonly string[], options: GitExecOptions = {}): string {
  return runGit(cwd, args, options).trim();
}

export { assertSafeGitArgs };
