/**
 * 仓库级 / 工作树级互斥（RFC-001 §4.4）。
 * - 复用 `sandbox/file-locks.ts` 的 `withFileLock`（进程内串行化）；
 * - 另加「已占用」快速拒绝：同一锁键正在执行时立即 `TARGET_BUSY`，不排队堆积；
 * - 锁键：`git:repo:<repoId>`（合并/推送/临时集成分支/reconcile）、`git:wt:<realWorktreePath>`（提交/丢弃/合并到该工作树）；
 * - 多锁按固定顺序获取（repo → worktree，路径字典序），避免死锁；
 * - Git 原生锁（index.lock / refs/*.lock）→ `GIT_LOCKED`，重试不超过 1 次（见 `retryGitLock`）。
 */
import { GitCollabError, isGitLockMessage } from "./errors.js";
import { withFileLock } from "../sandbox/file-locks.js";

const held = new Map<string, number>();

export function repoLockKey(repoId: string): string {
  return `git:repo:${repoId}`;
}

export function worktreeLockKey(realWorktreePath: string): string {
  return `git:wt:${realWorktreePath}`;
}

export function isLockHeld(key: string): boolean {
  return held.has(key);
}

/** 同步占用登记（用于测试/诊断）。 */
export function heldLockCount(): number {
  return held.size;
}

export interface LockOptions {
  /** 锁被占用时的错误码（默认 TARGET_BUSY） */
  busyCode?: "TARGET_BUSY";
  busyMessage?: string;
}

async function acquireSingle<T>(key: string, fn: () => Promise<T> | T, options: LockOptions): Promise<T> {
  if (held.has(key)) {
    throw new GitCollabError(options.busyCode ?? "TARGET_BUSY", options.busyMessage ?? "该仓库或工作树已有 Git 操作正在执行，请稍后重试");
  }
  held.set(key, Date.now());
  try {
    return await withFileLock(key, fn);
  } finally {
    held.delete(key);
  }
}

/**
 * 以固定顺序获取多个锁后执行 fn；任一锁被占用立即 `TARGET_BUSY`，已获取的锁随函数退出释放。
 * keys 去重后按字典序排序（`git:repo:` 天然先于 `git:wt:`）。
 */
export async function withGitLocks<T>(keys: readonly string[], fn: () => Promise<T> | T, options: LockOptions = {}): Promise<T> {
  const ordered = [...new Set(keys)].sort();
  const run = async (index: number): Promise<T> => {
    if (index >= ordered.length) return await fn();
    return acquireSingle(ordered[index]!, () => run(index + 1), options);
  };
  return run(0);
}

/** 仅仓库锁（合并/推送/临时集成分支/reconcile）。 */
export function withRepoLock<T>(repoId: string, fn: () => Promise<T> | T, options: LockOptions = {}): Promise<T> {
  return withGitLocks([repoLockKey(repoId)], fn, options);
}

/** 仅工作树锁（手动提交/丢弃）。 */
export function withWorktreeLock<T>(realWorktreePath: string, fn: () => Promise<T> | T, options: LockOptions = {}): Promise<T> {
  return withGitLocks([worktreeLockKey(realWorktreePath)], fn, options);
}

/** 仓库 + 工作树双锁（合并到目标工作树）：顺序固定 repo → worktree。 */
export function withRepoAndWorktreeLock<T>(
  repoId: string,
  realWorktreePath: string,
  fn: () => Promise<T> | T,
  options: LockOptions = {}
): Promise<T> {
  return withGitLocks([repoLockKey(repoId), worktreeLockKey(realWorktreePath)], fn, options);
}

export const GIT_LOCK_RETRY_DELAY_MS = 150;

/** Git 原生锁重试：最多重试 1 次（总尝试 2 次），仍失败抛 GIT_LOCKED。 */
export async function retryGitLock<T>(fn: () => Promise<T> | T, onLockError?: () => boolean, attempts = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      const isLock = error instanceof GitCollabError && error.code === "GIT_LOCKED"
        ? true
        : isGitLockMessage(message);
      if (!isLock) throw error;
      if (onLockError && !onLockError()) throw error;
      if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, GIT_LOCK_RETRY_DELAY_MS));
    }
  }
  if (lastError instanceof GitCollabError && lastError.code === "GIT_LOCKED") throw lastError;
  throw new GitCollabError("GIT_LOCKED", "Git 索引或引用锁被占用，请稍后重试", { cause: lastError });
}
