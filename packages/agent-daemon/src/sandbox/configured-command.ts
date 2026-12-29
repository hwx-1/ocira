import type { EngineSettings } from "@myagent/protocol-sdk";
import { runTerminalProcess } from "./terminal-process.js";
import { captureTerminalRoots, withTerminalSession } from "./terminal-session.js";

/** A configured script is user-selected, but runs with the task's current boundaries. */
export async function runConfiguredCommand(
  profile: EngineSettings["sandbox"], cwd: string, command: string, timeoutMs: number, signal?: AbortSignal
): Promise<{ ok: boolean; output: string; reason?: string }> {
  try {
    const roots = captureTerminalRoots(profile, cwd, []);
    const res = await withTerminalSession({ profile, roots, command, signal }, (launch, cwd) =>
      runTerminalProcess(launch, { cwd, timeoutMs, signal, pipes: true }));
    const output = res.output.trim();
    if (res.termination === "cancelled") return { ok: false, output, reason: "任务已取消" };
    if (res.termination === "timeout") return { ok: false, output, reason: "命令执行超时" };
    if (res.error || res.code !== 0) {
      return { ok: false, output, reason: res.error?.message ??
        `退出码 ${res.code}${res.signal ? `（信号 ${res.signal}）` : ""}` };
    }
    return { ok: true, output };
  } catch (error) {
    return { ok: false, output: "", reason: error instanceof Error ? error.message : String(error) };
  }
}
