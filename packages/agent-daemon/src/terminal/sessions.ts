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

// node-pty 是原生模块：Bun 单文件编译产物（/$bunfs/）里加载不到 pty.node，必须懒加载
let cachedPty: { spawn: typeof import("node-pty").spawn } | null | undefined;

function loadPty(): { spawn: typeof import("node-pty").spawn } | null {
  if (cachedPty !== undefined) return cachedPty;
  try {
    cachedPty = nodeRequire("node-pty");
  } catch {
    cachedPty = null;
    console.warn("[Terminal] node-pty 不可用（如 Bun 单文件发行构建），交互式终端不可用");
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
    { info: TerminalInfo; proc: import("node-pty").IPty; buffer: string }
  >();

  constructor(private readonly emit: (event: Record<string, unknown>) => void) {}

  create(params: { cwd?: string; cols?: number; rows?: number; shell?: string }): TerminalInfo {
    const pty = loadPty();
    if (!pty) throw new Error("node-pty 不可用：当前构建不支持交互式终端");
    const cwd = path.resolve(params.cwd?.trim() || process.cwd());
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
    const proc = pty.spawn(shell, [], { name: "xterm-256color", cols, rows, cwd, env: buildTerminalEnv() });
    const terminalId = `term_${randomUUID().slice(0, 8)}`;
    const info: TerminalInfo = { terminalId, cwd, shell, pid: proc.pid, cols, rows };
    const session = { info, proc, buffer: "" };
    this.sessions.set(terminalId, session);
    proc.onData((data) => {
      // 滚屏缓冲：远控 attach 时回放最近输出（上限 64KB）
      session.buffer = (session.buffer + data).slice(-64 * 1024);
      this.emit({ type: "terminal.output", terminalId, data });
    });
    proc.onExit(({ exitCode }) => {
      this.sessions.delete(terminalId);
      this.emit({ type: "terminal.exit", terminalId, exitCode });
    });
    return info;
  }

  input(terminalId: string, data: string): boolean {
    const session = this.sessions.get(terminalId);
    if (!session) return false;
    session.proc.write(data);
    return true;
  }

  resize(terminalId: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(terminalId);
    if (!session) return false;
    const nextCols = clamp(cols, session.info.cols, 20, 500);
    const nextRows = clamp(rows, session.info.rows, 5, 200);
    session.proc.resize(nextCols, nextRows);
    session.info.cols = nextCols;
    session.info.rows = nextRows;
    return true;
  }

  close(terminalId: string): boolean {
    const session = this.sessions.get(terminalId);
    if (!session) return false;
    // kill 会触发 onExit → 广播 terminal.exit 并清理会话
    session.proc.kill();
    return true;
  }

  list(): TerminalInfo[] {
    return [...this.sessions.values()].map((session) => session.info);
  }

  /** 终端信息（attach 校验用） */
  info(terminalId: string): TerminalInfo | null {
    return this.sessions.get(terminalId)?.info ?? null;
  }

  /** 挂上镜像时回放最近输出 */
  snapshot(terminalId: string): string | null {
    return this.sessions.get(terminalId)?.buffer ?? null;
  }

  closeAll(): void {
    for (const session of this.sessions.values()) {
      try {
        session.proc.kill();
      } catch {
        /* 进程可能已退出 */
      }
    }
  }
}
