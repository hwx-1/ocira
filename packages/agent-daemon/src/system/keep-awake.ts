import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";

/**
 * 防止系统空闲休眠：
 * - 任务 / 后台 job 运行期间按引用计数持有（acquire / release）；
 * macOS 使用 caffeinate，Linux 使用 systemd-inhibit。会话结束或设置关闭时释放。
 */
export class KeepAwake {
  private refCount = 0;
  private always = false;
  private whileRunning = true;
  private inhibitor: ChildProcess | null = null;

  public acquire() {
    this.refCount++;
    this.sync();
  }

  public release() {
    this.refCount = Math.max(0, this.refCount - 1);
    this.sync();
  }

  public configure(connection: { keepAwakeAlways: boolean; keepAwakeWhileRunning: boolean }) {
    this.always = connection.keepAwakeAlways;
    this.whileRunning = connection.keepAwakeWhileRunning;
    this.sync();
  }

  private sync() {
    const shouldHold = this.always || (this.whileRunning && this.refCount > 0);
    if (shouldHold) this.ensureHolding();
    else this.drop();
  }

  private ensureHolding() {
    const platform = os.platform();
    if (this.inhibitor || (platform !== "darwin" && platform !== "linux" && platform !== "win32")) return;
    try {
      const child = platform === "darwin"
        ? spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" })
        : platform === "linux"
          ? spawn("systemd-inhibit", ["--what=idle", "--who=Ocira", "--why=Agent is running", "--mode=block", "cat"], {
              stdio: ["pipe", "ignore", "ignore"]
            })
          : spawn(
              "powershell.exe",
              [
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                "Add-Type -Namespace Ocira -Name Power -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'; [Ocira.Power]::SetThreadExecutionState(0x80000001) | Out-Null; [Console]::In.ReadToEnd() | Out-Null; [Ocira.Power]::SetThreadExecutionState(0x80000000) | Out-Null"
              ],
              { stdio: ["pipe", "ignore", "ignore"] }
            );
      const clear = () => { if (this.inhibitor === child) this.inhibitor = null; };
      child.on("error", clear);
      child.on("exit", clear);
      child.stdin?.on("error", clear);
      child.unref();
      this.inhibitor = child;
    } catch {
      // 系统未提供休眠抑制时，任务仍可运行。
    }
  }

  private drop() {
    if (this.inhibitor) {
      if (this.inhibitor.stdin) this.inhibitor.stdin.end();
      else this.inhibitor.kill("SIGTERM");
      this.inhibitor = null;
    }
  }
}
