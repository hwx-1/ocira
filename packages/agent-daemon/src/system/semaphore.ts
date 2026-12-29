/**
 * 异步计数信号量（FIFO 唤醒）：用于任务级与 DAG 节点级并发上限。
 * acquire 在许可耗尽时挂起，直到其他持有者 release；不抢占、不超时。
 * 支持运行中调整上限（设置页改「速度」后立即生效）：缩小时不打断已持有者，
 * 只让后续 acquire 继续排队；放大时立即唤醒等待者。
 */
export class Semaphore {
  /** 当前空闲许可数；可能为负（上限被调小、已持有者超额时） */
  private permits: number;
  private limit: number;
  private waiters: (() => void)[] = [];

  constructor(permits: number) {
    this.limit = Math.max(1, Math.floor(permits));
    this.permits = this.limit;
  }

  /** 当前空闲许可数（<= 0 表示新 acquire 将排队） */
  get available(): number {
    return this.permits;
  }

  get queueLength(): number {
    return this.waiters.length;
  }

  public acquire(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.permits > 0) {
      this.permits--;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      if (!signal) return void this.waiters.push(resolve);
      const grant = () => {
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        const index = this.waiters.indexOf(grant);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(signal.reason);
      };
      this.waiters.push(grant);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  public release() {
    if (this.permits < 0) {
      this.permits++; // repay over-allocation after a limit reduction first
      return;
    }
    const next = this.waiters.shift();
    if (next) {
      // 许可直接移交等待者，不经过空闲计数
      next();
    } else {
      this.permits++;
    }
  }

  /** 运行中调整上限：放大时按 FIFO 唤醒等待者，缩小时只减少空闲许可 */
  public setLimit(permits: number) {
    const next = Math.max(1, Math.floor(permits));
    if (next === this.limit) return;
    this.permits += next - this.limit;
    this.limit = next;
    while (this.permits > 0 && this.waiters.length > 0) {
      this.permits--;
      this.waiters.shift()?.();
    }
  }
}
