import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";

/**
 * 防止系统空闲休眠：
 * - 任务 / 后台 job 运行期间按引用计数持有（acquire / release）；
 * - 设置页「连接 → 始终阻止休眠」打开时常驻持有（setAlways）。
 * macOS：持有 `caffeinate -i` 子进程；不再需要时立刻杀掉，不长期占用。
 * 其他平台：暂为空实现（Windows SetThreadExecutionState 需原生调用，后续规划）。
 */
export class KeepAwake {
  private refCount = 0;
  private always = false;
  private caffeinate: ChildProcess | null = null;

  public acquire() {
    this.refCount++;
    this.sync();
  }

  public release() {
    this.refCount = Math.max(0, this.refCount - 1);
    this.sync();
  }

  /** 常驻模式开关（设置页实时生效） */
  public setAlways(on: boolean) {
    if (on === this.always) return;
    this.always = on;
    this.sync();
  }

  private sync() {
    const shouldHold = this.always || this.refCount > 0;
    if (shouldHold) this.ensureHolding();
    else this.drop();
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
