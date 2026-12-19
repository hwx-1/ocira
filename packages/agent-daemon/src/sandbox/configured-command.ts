import { spawnSync } from "node:child_process";
import type { EngineSettings } from "@myagent/protocol-sdk";
import { terminalIsolation } from "./terminal-isolation.js";
import { prepareTerminalLaunch } from "./terminal-launch.js";

/** A configured command is already user-selected, but that is not a sandbox grant. */
export function runConfiguredCommand(
  profile: EngineSettings["sandbox"], cwd: string, command: string, timeoutMs: number
): { ok: boolean; output: string; reason?: string } {
  try {
    const launch = prepareTerminalLaunch(terminalIsolation(profile), profile, cwd, [], command);
    try {
      const res = spawnSync(launch.file, launch.args, {
        cwd, env: launch.env, timeout: timeoutMs, encoding: "utf8", maxBuffer: 8 * 1024 * 1024
      });
      const output = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim();
      if (res.error || res.status !== 0) {
        return { ok: false, output, reason: res.error?.message ??
          `退出码 ${res.status}${res.signal ? `（信号 ${res.signal}）` : ""}` };
      }
      return { ok: true, output };
    } finally { launch.cleanup(); }
  } catch (error) {
    return { ok: false, output: "", reason: error instanceof Error ? error.message : String(error) };
  }
}
