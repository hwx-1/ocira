/**
 * 进程内按 key（文件 realpath）的异步互斥锁。
 * 用于并发专家节点 / 并发任务写同一文件时的串行化与冲突检测。
 * 注意：仅覆盖 daemon 自身的文件工具写入；pty 命令内部的文件写入不受此锁约束（由 OS 沙箱兜底）。
 */
const tails = new Map<string, Promise<unknown>>();

export function withFileLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = tails.get(key) ?? Promise.resolve();
  // 无论前序成败都继续执行本次
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return run;
}