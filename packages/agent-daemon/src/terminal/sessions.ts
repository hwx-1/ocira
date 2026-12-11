import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { engineSettings } from "../system/settings.js";

/**
 * 交互式终端会话（对齐 Orca 的内嵌终端）：每个会话一个真 PTY，
 * 输出以事件流回推，输入 / 尺寸变化走 RPC。
 *
 * 与 pty-runner 的模型命令不同：这里是**用户自己**敲的终端，不走审批，
 * 但仍然不透传引擎持有的模型凭据（API Key / Token 一律剥掉）。
 */

const nodeRequire = createRequire(import.meta.url);

// node-pty 是原生模块：Bun 单文件编译产物（/$bunfs/）里加载不到 pty.node，必须懒加载。
// 发行版优先使用 Bun 内置 PTY；Node / tsx 开发模式继续使用 node-pty。
let cachedPty: { spawn: typeof import("node-pty").spawn } | null | undefined;
let ptyLoadError: string | null = null;

function loadPty(): { spawn: typeof import("node-pty").spawn } | null {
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

export interface TerminalInfo {
  terminalId: string;
  cwd: string;
  shell: string;
  pid: number;
  cols: number;
  rows: number;
}

interface PtySpawnOptions {
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  env: Record<string, string>;
}

interface PtyProcessHandle {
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
  onExit: (exitCode: number) => void
): PtyProcessHandle {
  const decoder = new TextDecoder();
  let exitCode: number | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const finish = (code: number | null) => {
    if (exitCode !== null) return;
    exitCode = code ?? 0;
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
      onExit(exitCode);
    } catch (err) {
      console.error(`[Terminal] exit callback failed: ${String(err)}`);
    }
  };

  const proc = bun.spawn([options.shell], {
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
      if (exitCode !== null) return;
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
  onExit: (exitCode: number) => void
): PtyProcessHandle {
  const proc = pty.spawn(options.shell, [], {
    name: "xterm-256color",
    cols: options.cols,
    rows: options.rows,
    cwd: options.cwd,
    env: options.env
  });
  proc.onData(onData);
  proc.onExit(({ exitCode }) => onExit(exitCode));
  return {
    pid: proc.pid,
    write: (data) => proc.write(data),
    resize: (cols, rows) => proc.resize(cols, rows),
    kill: () => proc.kill()
  };
}

function spawnPty(
  options: PtySpawnOptions,
  onData: (data: string) => void,
  onExit: (exitCode: number) => void
): PtyProcessHandle {
  const bun = bunRuntime();
  const isBun = Boolean((process.versions as { bun?: string }).bun);
  const errors: string[] = [];

  // Bun 运行时优先用内置 PTY：单文件编译后 require("node-pty") 通常无法定位 prebuilds。
  if (bun && isBun) {
    try {
      return spawnBunPty(bun, options, onData, onExit);
    } catch (err) {
      errors.push(`Bun PTY: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const pty = loadPty();
  if (pty) {
    try {
      return spawnNodePty(pty, options, onData, onExit);
    } catch (err) {
      errors.push(`node-pty: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (ptyLoadError) {
    errors.push(`node-pty: ${ptyLoadError}`);
  }

  if (!isBun && bun) {
    try {
      return spawnBunPty(bun, options, onData, onExit);
    } catch (err) {
      errors.push(`Bun PTY: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`交互式终端不可用：${errors.join("；") || "未找到可用 PTY 后端"}`);
}

const CREDENTIAL_ENV_RE = /(API_KEY|_TOKEN|_SECRET|PASSWORD|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL)/i;

function buildTerminalEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && !CREDENTIAL_ENV_RE.test(key)) env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  return env;
}

function clamp(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.round(num), min), max);
}

export class TerminalManager {
  private readonly sessions = new Map<
    string,
    { info: TerminalInfo; proc: PtyProcessHandle | null; buffer: string; totalChars: number }
  >();

  constructor(private readonly emit: (event: Record<string, unknown>) => void) {}

  create(params: { cwd?: string; cols?: number; rows?: number; shell?: string }): TerminalInfo {
    const requestedCwd = params.cwd?.trim() || process.cwd();
    // 桌面端未选择项目时可能带着占位工作区路径：无效目录回落到用户主目录，而不是让终端启动失败。
    const cwd = fs.existsSync(requestedCwd) ? path.resolve(requestedCwd) : os.homedir();
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`目录不存在或不是目录: ${cwd}`);
    }
    const shell =
      params.shell?.trim() ||
      engineSettings.get().terminal.shell.trim() ||
      process.env.SHELL ||
      (os.platform() === "win32" ? "powershell.exe" : "/bin/zsh");
    const cols = clamp(params.cols, 80, 20, 500);
    const rows = clamp(params.rows, 24, 5, 200);
    const terminalId = `term_${randomUUID().slice(0, 8)}`;
    const session: { info: TerminalInfo; proc: PtyProcessHandle | null; buffer: string; totalChars: number } = {
      info: { terminalId, cwd, shell, pid: 0, cols, rows },
      proc: null,
      buffer: "",
      totalChars: 0
    };
    this.sessions.set(terminalId, session);
    try {
      const proc = spawnPty(
        { shell, cwd, cols, rows, env: buildTerminalEnv() },
        (data) => {
          // 滚屏缓冲：远控 attach / 桌面端重连时回放最近输出（上限 256KB）。
          // offset 是从会话开始累计的字符数，客户端可据此去重，避免快照与实时事件重叠。
          const offset = session.totalChars;
          session.totalChars += data.length;
          session.buffer = (session.buffer + data).slice(-256 * 1024);
          this.emit({ type: "terminal.output", terminalId, data, offset });
        },
        (exitCode) => {
          if (this.sessions.get(terminalId) !== session) return;
          this.sessions.delete(terminalId);
          this.emit({ type: "terminal.exit", terminalId, exitCode });
        }
      );
      session.proc = proc;
      session.info.pid = proc.pid;
      return session.info;
    } catch (err) {
      this.sessions.delete(terminalId);
      throw err;
    }
  }

  input(terminalId: string, data: string): boolean {
    const session = this.sessions.get(terminalId);
    if (!session?.proc) return false;
    session.proc.write(data);
    return true;
  }

  resize(terminalId: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(terminalId);
    if (!session?.proc) return false;
    const nextCols = clamp(cols, session.info.cols, 20, 500);
    const nextRows = clamp(rows, session.info.rows, 5, 200);
    session.proc.resize(nextCols, nextRows);
    session.info.cols = nextCols;
    session.info.rows = nextRows;
    return true;
  }

  close(terminalId: string): boolean {
    const session = this.sessions.get(terminalId);
    if (!session?.proc) return false;
    // 先从表中摘除，避免 onExit 延迟期间重复关闭；仍广播退出事件让所有视图收敛。
    this.sessions.delete(terminalId);
    try {
      session.proc.kill();
    } catch {
      /* 进程可能已退出 */
    }
    this.emit({ type: "terminal.exit", terminalId, exitCode: 0, closedByClient: true });
    return true;
  }

  list(): TerminalInfo[] {
    return [...this.sessions.values()].map((session) => session.info);
  }

  /** 终端信息（attach 校验用） */
  info(terminalId: string): TerminalInfo | null {
    return this.sessions.get(terminalId)?.info ?? null;
  }

  /** 挂上镜像时回放最近输出；offset 为缓冲区首个字符在完整输出流中的位置 */
  snapshot(terminalId: string): { snapshot: string; offset: number; totalChars: number } | null {
    const session = this.sessions.get(terminalId);
    if (!session) return null;
    return {
      snapshot: session.buffer,
      offset: Math.max(0, session.totalChars - session.buffer.length),
      totalChars: session.totalChars
    };
  }

  closeAll(): void {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of sessions) {
      try {
        session.proc?.kill();
      } catch {
        /* 进程可能已退出 */
      }
    }
  }
}
