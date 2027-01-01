import { createRequire } from "node:module";

const nodeRequire = createRequire(import.meta.url);

// node-pty 是原生模块：Bun 单文件编译产物（/$bunfs/）里加载不到 pty.node，必须懒加载。
// 发行版优先使用 Bun 内置 PTY；Node / tsx 开发模式继续使用 node-pty。
let cachedPty: { spawn: typeof import("node-pty").spawn } | null | undefined;
let ptyLoadError: string | null = null;

export function loadPty(): { spawn: typeof import("node-pty").spawn } | null {
  if (cachedPty !== undefined) return cachedPty;
  try {
    cachedPty = nodeRequire("node-pty");
    ptyLoadError = null;
  } catch (err) {
    cachedPty = null;
    ptyLoadError = err instanceof Error ? err.message : String(err);
  }
  return cachedPty ?? null;
}

interface PtySpawnOptions {
  shell: string;
  args?: string[];
  cwd: string;
  cols: number;
  rows: number;
  env: Record<string, string>;
}

export interface PtyProcessHandle {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

interface BunTerminal {
  write(data: string | Uint8Array): unknown;
  resize(cols: number, rows: number): void;
  close(): void;
}

interface BunSubprocess {
  pid: number;
  terminal: BunTerminal | null;
  exited: Promise<number | null>;
  kill(signal?: string): void;
}

interface BunRuntime {
  spawn(command: string[], options: Record<string, unknown>): BunSubprocess;
}

function bunRuntime(): BunRuntime | null {
  const bun = (globalThis as { Bun?: BunRuntime }).Bun;
  return bun && typeof bun.spawn === "function" ? bun : null;
}

/** Bun 1.3.5+ 内置 PTY，无外部原生模块，适合单文件 Sidecar。 */
function spawnBunPty(
  bun: BunRuntime,
  options: PtySpawnOptions,
  onData: (data: string) => void,
  onExit: (exitCode: number | null, signal?: number) => void
): PtyProcessHandle {
  const decoder = new TextDecoder();
  let exited = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const finish = (code: number | null) => {
    if (exited) return;
    exited = true;
    try {
      const tail = decoder.decode();
      if (tail) onData(tail);
    } catch {
      /* 末尾不完整字节直接忽略 */
    }
    if (killTimer) clearTimeout(killTimer);
    try {
      terminal.close();
    } catch {
      /* 进程退出时 PTY 可能已关闭 */
    }
    try {
      onExit(code);
    } catch (err) {
      console.error(`[Terminal] exit callback failed: ${String(err)}`);
    }
  };

  const proc = bun.spawn([options.shell, ...(options.args ?? [])], {
    cwd: options.cwd,
    env: options.env,
    // stdin/stdout/stderr 全部接到同一个伪终端；引擎自身的 stdio 不受影响。
    terminal: {
      cols: options.cols,
      rows: options.rows,
      name: "xterm-256color",
      data(_terminal: BunTerminal, data: string | Uint8Array) {
        const text = typeof data === "string" ? data : decoder.decode(data, { stream: true });
        if (text) onData(text);
      }
    }
  });
  if (!proc.terminal) {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* noop */
    }
    throw new Error("Bun 未返回 PTY（当前平台或 Bun 版本不支持）");
  }
  const terminal = proc.terminal;
  void proc.exited.then((code) => finish(code)).catch(() => finish(1));

  return {
    pid: proc.pid,
    write(data) {
      terminal.write(data);
    },
    resize(cols, rows) {
      terminal.resize(cols, rows);
    },
    kill() {
      if (exited) return;
      // 交互式 shell 可能忽略 SIGTERM：先挂起 / 关闭 PTY，再兜底强杀，避免标签关了进程还在。
      try {
        proc.kill("SIGHUP");
      } catch {
        /* 已退出 */
      }
      try {
        terminal.close();
      } catch {
        /* 已关闭 */
      }
      killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* 已退出 */
        }
      }, 800);
      killTimer.unref?.();
    }
  };
}

function spawnNodePty(
  pty: { spawn: typeof import("node-pty").spawn },
  options: PtySpawnOptions,
  onData: (data: string) => void,
  onExit: (exitCode: number | null, signal?: number) => void
): PtyProcessHandle {
  const proc = pty.spawn(options.shell, options.args ?? [], {
    name: "xterm-256color",
    cols: options.cols,
    rows: options.rows,
    cwd: options.cwd,
    env: options.env
  });
  proc.onData(onData);
  proc.onExit(({ exitCode, signal }) => onExit(exitCode, signal));
  return {
    pid: proc.pid,
    write: (data) => proc.write(data),
    resize: (cols, rows) => proc.resize(cols, rows),
    kill: () => proc.kill()
  };
}

export function spawnPty(
  options: PtySpawnOptions,
  onData: (data: string) => void,
  onExit: (exitCode: number | null, signal?: number) => void
): PtyProcessHandle {
  // Select the backend before dispatch. Once a process may have started it
  // must never be replayed through another transport on a launch error.
  const bun = bunRuntime();
  if (bun && process.platform !== "win32") return spawnBunPty(bun, options, onData, onExit);
  const pty = loadPty();
  if (!pty) throw new Error("交互式终端不可用 " + (ptyLoadError || "缺少 PTY 后端"));
  return spawnNodePty(pty, options, onData, onExit);
}

const CREDENTIAL_ENV_RE = /(API_KEY|_TOKEN|_SECRET|PASSWORD|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL)/i;

export function buildTerminalEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && !CREDENTIAL_ENV_RE.test(key)) env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  return env;
}
