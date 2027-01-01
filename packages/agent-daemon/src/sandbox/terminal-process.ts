import { spawn, type ChildProcess } from "node:child_process";
import { loadPty } from "../terminal/pty.js";
import type { TerminalLaunch } from "./terminal-launch.js";

/** bwrap reads its filter from child fd 3. Keep every transport in sync. */
export function terminalStdio(launch: Pick<TerminalLaunch, "extraFd">, log?: number): Array<"ignore" | "pipe" | number> {
  const output = log ?? "pipe";
  return ["ignore", output, output, ...(launch.extraFd === undefined ? [] : [launch.extraFd])];
}

export function signalChild(child: ChildProcess, signal: NodeJS.Signals): boolean {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
  if (process.platform !== "win32") {
    try { process.kill(-child.pid, signal); return true; } catch { /* try the owned child handle */ }
  }
  try { return child.kill(signal); } catch { return false; }
}

interface ProcessOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  pipes?: boolean;
  onData?: (chunk: string) => void;
}

type Exit = { code: number | null; signal?: NodeJS.Signals | number | null; error?: Error };
type Termination = "cancelled" | "timeout";

function startProcess(
  launch: TerminalLaunch, options: ProcessOptions, data: (chunk: string) => void, exit: (result: Exit) => void
): () => void {
  const { file, args, env, extraFd } = launch;
  const { cwd } = options;
  const pty = launch.pipeOnly || options.pipes || extraFd !== undefined ? null : loadPty();
  if (pty) {
    try {
      const terminal = pty.spawn(file, args, { name: "xterm-color", cols: 120, rows: 30, cwd, env });
      // Convert the PTY line discipline's ONLCR expansion back to the bytes
      // a pipe would report. Preserve progress CRs, including split chunks.
      let pendingCR = "";
      terminal.onData(chunk => {
        const value = pendingCR + chunk;
        pendingCR = value.endsWith("\r") ? "\r" : "";
        const output = value.slice(0, value.length - pendingCR.length).replace(/\r\n/gu, "\n");
        if (output) data(output);
      });
      terminal.onExit(({ exitCode, signal }) => {
        if (pendingCR) data(pendingCR);
        exit({ code: signal ? -1 : exitCode, signal });
      });
      return () => {
        if (process.platform !== "win32" && terminal.pid > 0) {
          try { process.kill(-terminal.pid, "SIGKILL"); return; } catch { /* no process group */ }
        }
        if (process.platform === "win32") terminal.kill();
        else terminal.kill("SIGKILL");
      };
    } catch (error) {
      // Only retry a known pre-spawn failure. Never retry a command that may have run.
      if (process.platform !== "darwin" || !(error instanceof Error) || error.message !== "posix_spawnp failed.") throw error;
    }
  }
  const child = spawn(file, args, {
    cwd, env, detached: process.platform !== "win32",
    stdio: terminalStdio(launch)
  });
  child.stdout?.setEncoding("utf8").on("data", data);
  child.stderr?.setEncoding("utf8").on("data", data);
  child.on("error", error => {
    // A failed signal is not an exit. Keep the write claim while the process lives.
    if (!child.pid) exit({ code: null, error });
  });
  child.once("close", (code, signal) => exit({ code, signal }));
  return () => {
    // A shell can exit normally or by signal while children still own its pipes.
    const exited = child.exitCode !== null || child.signalCode !== null;
    if (process.platform !== "win32" && child.pid && exited) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* group already gone */ }
    } else signalChild(child, "SIGKILL");
    // Wait for the owned process, but never wait on an inherited pipe forever.
    const closePipes = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    if (exited) closePipes();
    else child.once("exit", closePipes);
  };
}

/** Bound memory during execution while retaining the beginning and the latest diagnostics. */
export class TerminalOutput {
  private head = "";
  private tail = "";
  private total = 0;

  append(chunk: string) {
    this.total += chunk.length;
    const take = Math.min(8_000 - this.head.length, chunk.length);
    this.head += chunk.slice(0, take);
    this.tail = (this.tail + chunk.slice(take)).slice(-16_000);
  }

  text(): string {
    return this.total <= 24_000 ? this.head + this.tail
      : `${this.head}\n…[输出过长，已省略中间 ${this.total - 24_000} 字符]…\n${this.tail}`;
  }
}

export function runTerminalProcess(launch: TerminalLaunch, options: ProcessOptions): Promise<Exit & {
  output: string; termination?: Termination;
}> {
  return new Promise((resolve, reject) => {
    const { signal } = options;
    signal?.throwIfAborted();
    const output = new TerminalOutput();
    let termination: Termination | undefined;
    let settled = false;
    let timer: NodeJS.Timeout;
    let kill: () => void;
    const terminate = (reason: Termination) => {
      if (settled || termination) return;
      termination = reason;
      try { kill(); } catch { /* wait for the exit receipt */ }
    };
    const onAbort = () => terminate("cancelled");
    const exit = (result: Exit) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ ...result, output: output.text(), termination });
    };
    try {
      kill = startProcess(launch, options, chunk => {
        if (settled) return;
        output.append(chunk);
        try { options.onData?.(chunk); }
        catch { /* a disconnected observer cannot own process cleanup */ }
      }, exit);
    } catch (error) {
      reject(new Error(`[Error] 终端启动失败：${String(error)}`, { cause: error }));
      return;
    }
    if (settled) return;
    timer = setTimeout(() => terminate("timeout"), options.timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}
