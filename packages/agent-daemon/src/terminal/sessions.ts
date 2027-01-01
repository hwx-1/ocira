import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { buildTerminalEnv, spawnPty, type PtyProcessHandle } from "./pty.js";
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

export interface TerminalInfo {
  terminalId: string;
  cwd: string;
  shell: string;
  pid: number;
  cols: number;
  rows: number;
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
          this.emit({ type: "terminal.exit", terminalId, exitCode: exitCode ?? -1 });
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
