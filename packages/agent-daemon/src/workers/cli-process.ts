import { spawn } from "node:child_process";
import { signalChild } from "../sandbox/terminal-process.js";
import { spawnPty } from "../terminal/pty.js";
import { cliProtocol } from "./cli-result.js";

export interface CliProcess {
  pid: number;
  paste?(data: string): void;
  interrupt(): boolean;
  kill(): void;
}

/** JSON clients have a single instruction, a stdout protocol, and an exit.
 * Keep stderr visible to people without admitting it as a completion event.
 * Interactive workers keep a real PTY, including in the Bun sidecar. */
export function spawnCliProcess(command: string[], cwd: string, env: Record<string, string>, cols: number, rows: number,
  onData: (text: string, protocol?: boolean) => void,
  onExit: (code: number | null, signal?: number | NodeJS.Signals) => void): CliProcess {
  const [shell, ...args] = command;
  if (!cliProtocol(command)) {
    const pty = spawnPty({ shell, args, cwd, cols, rows, env }, onData, onExit);
    return { pid: pty.pid, paste: pty.write, interrupt: () => { pty.write("\x03"); return true; }, kill: pty.kill };
  }
  const child = spawn(shell, args, {
    cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32"
  });
  let failed = false;
  child.once("error", () => { failed = true; });
  // A failed spawn still emits error and close asynchronously. It never
  // acquired a session, so its late close must not settle a new worker.
  if (!child.pid) throw new Error("无法启动外部 CLI，请检查可执行文件和权限");
  child.stdout.setEncoding("utf8").on("data", (data: string) => onData(data, true));
  child.stderr.setEncoding("utf8").on("data", (data: string) => onData(data));
  // close, not exit, guarantees both pipes have drained.
  child.once("close", (code, signal) => onExit(failed ? null : code, signal ?? undefined));
  return {
    pid: child.pid,
    interrupt: () => signalChild(child, "SIGINT"),
    kill: () => { signalChild(child, "SIGKILL"); }
  };
}
