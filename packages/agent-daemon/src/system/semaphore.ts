/**
 * 异步计数信号量（FIFO 唤醒）：用于任务级与 DAG 节点级并发上限。
 * acquire 在许可耗尽时挂起，直到其他持有者 release；不抢占、不超时。
 */
export class Semaphore {
  private permits: number;
  private waiters: (() => void)[] = [];

  constructor(permits: number) {
    this.permits = Math.max(1, Math.floor(permits));
  }

  /** 当前空闲许可数（0 表示新 acquire 将排队） */
  get available(): number {
    return this.permits;
  }

  get queueLength(): number {
    return this.waiters.length;
  }

  public acquire(): Promise<void> {
    if (this.permits > 0) {
      this.permits--;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  public release() {
    const next = this.waiters.shift();
    if (next) {
      // 许可直接移交等待者，不经过空闲计数
      next();
    } else {
      this.permits++;
    }
  }
}