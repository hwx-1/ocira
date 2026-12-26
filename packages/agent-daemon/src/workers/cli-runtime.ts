/**
 * cli 运行时：把外部 agent CLI（Claude Code / Codex / Gemini / Kimi / 自定义命令）跑在真 PTY 里。
 *
 * 约定（对齐 Orca 拉起「任意 CLI agent」的方式）：
 * - 首条指令走 argv 槽位：`<cmd> [args] -- "<spec>"`；
 * - 后续指令等 TUI 空闲后用 bracketed paste 注入（`\x1b[200~ … \x1b[201~` + 回车）；
 * - 静默只触发人工复核，新的终端输出会使待确认结果失效；
 * - 进程退出且未确认回合完成时，状态不可证（unverifiable），上层不得自动恢复。
 *
 * 安全边界：只允许通过 worker 指令队列注入（上层走审批），不提供任意终端打字通道；
 * 环境变量剥掉凭据，与交互式终端一致。
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { localCliEnv } from "../model-pool/local-agents/discovery.js";

const nodeRequire = createRequire(import.meta.url);

/** TUI 静默只意味着可以探测，不能证明本轮完成。 */
export const CLI_IDLE_MS = 1500;
let cachedPty: { spawn: typeof import("node-pty").spawn } | null | undefined;

function loadPty(): { spawn: typeof import("node-pty").spawn } | null {
  if (cachedPty !== undefined) return cachedPty;
  try {
    cachedPty = nodeRequire("node-pty");
  } catch {
    cachedPty = null;
    console.warn("[WorkerCLI] node-pty 不可用（如 Bun 单文件发行构建），cli 运行时不可用");
  }
  return cachedPty ?? null;
}

const CREDENTIAL_ENV_RE = /(API_KEY|_TOKEN|_SECRET|PASSWORD|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL)/i;

function buildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && !CREDENTIAL_ENV_RE.test(key)) env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  return env;
}

/** 去掉 ANSI 控制序列，得到「当前可见文本」（屏幕帧读取用） */
export function stripAnsi(input: string): string {
  return input
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B[@-Z\\-_]/g, "")
    .replace(/\r/g, "");
}

export interface CliSessionInfo {
  workerId: string;
  pid: number;
  cwd: string;
  command: string[];
  exited: boolean;
  exitCode: number | null;
  lastOutputAt: number;
  /** 累计输出字节数（屏幕读取的游标：数值变化即表示有新输出） */
  outputBytes: number;
}

interface CliSession {
  info: CliSessionInfo;
  proc: import("node-pty").IPty;
  buffer: string;
  onActivity?: (reason: string) => void;
}

const BUFFER_LIMIT = 256 * 1024;

export class WorkerCliRuntime {
  private readonly sessions = new Map<string, CliSession>();

  constructor(private readonly emit: (event: Record<string, unknown>) => void) {}

  /** 拉起外部 agent：argv = [file, ...args, "--", spec] */
  public start(params: {
    workerId: string;
    cwd: string;
    command: string[];
    spec: string;
    cols?: number;
    rows?: number;
  }): CliSessionInfo {
    const pty = loadPty();
    if (!pty) throw new Error("node-pty 不可用：当前构建不支持 cli 运行时");
    const [file, ...args] = params.command;
    if (!file) throw new Error("命令不能为空");
    const cwd = path.resolve(params.cwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`工作目录不存在或不是目录: ${cwd}`);
    }
    if (this.sessions.has(params.workerId)) throw new Error(`worker ${params.workerId} 已有运行中的 cli 会话`);

    const argv = [...args, "--", params.spec];
    const proc = pty.spawn(file, argv, {
      name: "xterm-256color",
      cols: params.cols ?? 120,
      rows: params.rows ?? 32,
      cwd,
      env: localCliEnv(file, buildEnv())
    });
    const info: CliSessionInfo = {
      workerId: params.workerId,
      pid: proc.pid,
      cwd,
      command: [file, ...argv],
      exited: false,
      exitCode: null,
      lastOutputAt: Date.now(),
      outputBytes: 0
    };
    const session: CliSession = { info, proc, buffer: "" };
    this.sessions.set(params.workerId, session);

    proc.onData((data) => {
      session.buffer = (session.buffer + data).slice(-BUFFER_LIMIT);
      info.lastOutputAt = Date.now();
      info.outputBytes += Buffer.byteLength(data);
      session.onActivity?.("cli-resumed");
      this.emit({ type: "worker.output", workerId: params.workerId, data });
    });
    proc.onExit(({ exitCode }) => {
      info.exited = true;
      info.exitCode = exitCode ?? null;
      this.sessions.delete(params.workerId);
      session.onActivity?.("cli-exit");
      this.emit({ type: "worker.exit", workerId: params.workerId, exitCode: exitCode ?? null });
    });
    return info;
  }

  public info(workerId: string): CliSessionInfo | null {
    return this.sessions.get(workerId)?.info ?? null;
  }

  public write(workerId: string, data: string): boolean {
    const session = this.sessions.get(workerId);
    if (!session) return false;
    session.proc.write(data);
    return true;
  }

  /** bracketed paste 注入一条指令（默认带提交回车） */
  public paste(workerId: string, text: string, opts: { enter?: boolean } = {}): boolean {
    return this.write(workerId, `\x1b[200~${text}\x1b[201~${opts.enter === false ? "" : "\r"}`);
  }

  /** 打断当前回合（Ctrl-C） */
  public interrupt(workerId: string): boolean {
    return this.write(workerId, "\x03");
  }

  /** 当前屏幕文本（去转义后的可见缓冲尾部） */
  public screen(workerId: string, maxLines = 200): string | null {
    const session = this.sessions.get(workerId);
    if (!session) return null;
    const lines = stripAnsi(session.buffer).split("\n");
    return lines.slice(-Math.max(1, maxLines)).join("\n");
  }

  public rawTail(workerId: string, maxBytes = 64 * 1024): string | null {
    const session = this.sessions.get(workerId);
    if (!session) return null;
    return session.buffer.slice(-maxBytes);
  }

  /** Invalidate a pending review on the first new byte, exit, or overall turn deadline. */
  public onActivity(workerId: string, deadline: number, notify: (reason: string) => void) {
    const session = this.sessions.get(workerId);
    if (!session) throw new Error("外部 CLI 已退出");
    const clear = () => {
      clearTimeout(timer);
      if (session.onActivity === invalidate) delete session.onActivity;
    };
    const invalidate = (reason: string) => { clear(); notify(reason); };
    const timer = setTimeout(() => invalidate("cli-timeout"), Math.max(0, deadline - Date.now()));
    timer.unref();
    session.onActivity = invalidate;
    return clear;
  }

  /** 静默 idleMs 视为 TUI 空闲 */
  public isIdle(workerId: string, idleMs: number): boolean {
    const session = this.sessions.get(workerId);
    if (!session) return false;
    return Date.now() - session.info.lastOutputAt >= idleMs;
  }

  /** 等 TUI 空闲 / 进程退出 / 超时 */
  public async waitForIdle(workerId: string, idleMs: number, timeoutMs: number): Promise<"idle" | "exit" | "timed_out"> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const session = this.sessions.get(workerId);
      if (!session) return "exit";
      if (Date.now() - session.info.lastOutputAt >= idleMs) return "idle";
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    return this.sessions.has(workerId) ? "timed_out" : "exit";
  }

  public stop(workerId: string): boolean {
    const session = this.sessions.get(workerId);
    if (!session) return false;
    session.proc.kill();
    return true;
  }

  public stopAll(): void {
    for (const session of this.sessions.values()) {
      try {
        session.proc.kill();
      } catch {
        /* 进程可能已退出 */
      }
    }
  }
}
