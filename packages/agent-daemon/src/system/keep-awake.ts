import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";

/**
 * 任务/后台 job 运行期间防止系统空闲休眠（引用计数）。
 * macOS：持有 `caffeinate -i` 子进程；计数归零即杀掉，不长期占用。
 * 其他平台：暂为空实现（Windows SetThreadExecutionState 需原生调用，后续规划）。
 */
export class KeepAwake {
  private refCount = 0;
  private caffeinate: ChildProcess | null = null;

  public acquire() {
    this.refCount++;
    this.ensureHolding();
  }

  public release() {
    this.refCount = Math.max(0, this.refCount - 1);
    if (this.refCount === 0) this.drop();
  }

  private ensureHolding() {
    if (os.platform() !== "darwin" || this.caffeinate) return;
    try {
      const child = spawn("caffeinate", ["-i"], { stdio: "ignore", detached: false });
      child.on("error", () => { this.caffeinate = null; });
      child.on("exit", () => { this.caffeinate = null; });
      child.unref();
      this.caffeinate = child;
    } catch {
      // caffeinate 不可用时静默降级
    }
  }

  private drop() {
    if (this.caffeinate) {
      try { this.caffeinate.kill("SIGTERM"); } catch { /* ignore */ }
      this.caffeinate = null;
    }
  }
}