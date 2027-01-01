/**
 * cli 运行时：把外部 agent CLI（Claude Code / Codex / Gemini / Kimi / 自定义命令）按协议使用交互 PTY 或单次 JSON 进程。
 *
 * 约定（对齐 Orca 拉起「任意 CLI agent」的方式）：
 * - 首条指令走 argv 槽位：`<cmd> [args] -- "<spec>"`；
 * - 后续指令经审批后使用新的一次性进程，交互终端用 bracketed paste 注入；
 * - 静默只触发人工复核，新的终端输出会使待确认结果失效；
 * - 只有专用 JSON 进程的成功终态可以自动结算，其他正常退出需要人工核对。
 *
 * 安全边界：只允许通过 worker 指令队列注入（上层走审批），不提供任意终端打字通道；
 * 环境变量剥掉凭据，与交互式终端一致。
 */
import { readCliResult, type CliResult } from "./cli-result.js";
import { buildTerminalEnv } from "../terminal/pty.js";
import { spawnCliProcess, type CliProcess } from "./cli-process.js";
import fs from "node:fs";
import path from "node:path";
import { localCliEnv } from "../model-pool/local-agents/discovery.js";

/** TUI 静默只意味着可以探测，不能证明本轮完成。 */
export const CLI_IDLE_MS = 1500;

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
  dispatch?: { round: number; instructionId: number };
  pid: number;
  cwd: string;
  command: string[];
  exited: boolean;
  exitCode: number | null;
  exitSignal?: number | NodeJS.Signals;
  result?: CliResult;
  lastOutputAt: number;
  /** 累计输出字节数（屏幕读取的游标：数值变化即表示有新输出） */
  outputBytes: number;
}

interface CliSession {
  info: CliSessionInfo;
  proc: CliProcess;
  buffer: string;
  onActivity?: (reason: string) => void;
}

const BUFFER_LIMIT = 256 * 1024;

export class WorkerCliRuntime {
  private readonly sessions = new Map<string, CliSession>();
  // A terminal may exit before the user opens its review. Keep bounded screen
  // snapshots separately from the live session map. Never allow more input.
  private readonly recent = new Map<string, { buffer: string; bytes: number }>();

  constructor(private readonly emit: (event: Record<string, unknown>) => void) {}

  /** 拉起外部 agent：argv = [file, ...args, "--", spec] */
  public start(params: {
    workerId: string;
    cwd: string;
    command: string[];
    spec: string;
    dispatch?: CliSessionInfo["dispatch"];
    cols?: number;
    rows?: number;
  }): CliSessionInfo {
    const [file, ...args] = params.command;
    if (!file) throw new Error("命令不能为空");
    const cwd = path.resolve(params.cwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`工作目录不存在或不是目录: ${cwd}`);
    }
    if (this.sessions.has(params.workerId)) throw new Error(`worker ${params.workerId} 已有运行中的 cli 会话`);

    const argv = [...args, "--", params.spec];
    const info: CliSessionInfo = {
      workerId: params.workerId,
      dispatch: params.dispatch,
      pid: 0,
      cwd,
      command: [file, ...argv],
      exited: false,
      exitCode: null,
      lastOutputAt: Date.now(),
      outputBytes: 0
    };
    let protocolBuffer = "";
    const receive = (data: string, protocol?: boolean) => {
      if (protocol) protocolBuffer = (protocolBuffer + data).slice(-BUFFER_LIMIT);
      session.buffer = (session.buffer + data).slice(-BUFFER_LIMIT);
      info.lastOutputAt = Date.now();
      info.outputBytes += Buffer.byteLength(data);
      session.onActivity?.("cli-resumed");
      this.emit({ type: "worker.output", workerId: params.workerId, data });
    };
    const exited = (exitCode: number | null, signal?: number | NodeJS.Signals) => {
      if (this.sessions.get(params.workerId) !== session) return;
      info.exited = true;
      info.exitCode = exitCode ?? null;
      info.exitSignal = signal;
      info.result = readCliResult(info.workerId, info.command, protocolBuffer, info.exitCode, signal);
      this.recent.set(params.workerId, { buffer: session.buffer, bytes: info.outputBytes });
      if (this.recent.size > 16) this.recent.delete(this.recent.keys().next().value!);
      this.sessions.delete(params.workerId);
      session.onActivity?.("cli-exit");
      this.emit({ type: "worker.exit", workerId: params.workerId, exitCode: exitCode ?? null });
    };
    const proc = spawnCliProcess(info.command, cwd, localCliEnv(file, buildTerminalEnv()) as Record<string, string>,
      params.cols ?? 120, params.rows ?? 32, receive, exited);
    info.pid = proc.pid;
    const session: CliSession = { info, proc, buffer: "" };
    this.recent.delete(params.workerId);
    this.sessions.set(params.workerId, session);
    return info;
  }

  public info(workerId: string): CliSessionInfo | null {
    return this.sessions.get(workerId)?.info ?? null;
  }

  public write(workerId: string, data: string): boolean {
    const session = this.sessions.get(workerId);
    if (!session?.proc.paste) return false;
    session.proc.paste(data);
    return true;
  }

  /** bracketed paste 注入一条指令（默认带提交回车） */
  public paste(workerId: string, text: string, opts: { enter?: boolean } = {}): boolean {
    return this.write(workerId, `\x1b[200~${text}\x1b[201~${opts.enter === false ? "" : "\r"}`);
  }

  /** 打断当前回合（Ctrl-C） */
  public interrupt(workerId: string): boolean {
    return this.sessions.get(workerId)?.proc.interrupt() ?? false;
  }

  public outputBytes(workerId: string) {
    return this.info(workerId)?.outputBytes ?? this.recent.get(workerId)?.bytes ?? 0;
  }

  /** 当前屏幕文本（去转义后的可见缓冲尾部） */
  public screen(workerId: string, maxLines = 200): string | null {
    const session = this.sessions.get(workerId) ?? this.recent.get(workerId);
    if (!session) return null;
    const lines = stripAnsi(session.buffer).split("\n");
    return lines.slice(-Math.max(1, maxLines)).join("\n");
  }

  public rawTail(workerId: string, maxBytes = 64 * 1024): string | null {
    const session = this.sessions.get(workerId) ?? this.recent.get(workerId);
    if (!session) return null;
    return session.buffer.slice(-maxBytes);
  }

  /** Invalidate a pending review on new output or exit. Human review has no computation deadline. */
  public onActivity(workerId: string, notify: (reason: string) => void) {
    const session = this.sessions.get(workerId);
    if (!session) throw new Error("外部 CLI 已退出");
    const clear = () => {
      if (session.onActivity === invalidate) delete session.onActivity;
    };
    const invalidate = (reason: string) => { clear(); notify(reason); };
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
    const session = this.sessions.get(workerId);
    if (!session) return "exit";
    while (Date.now() < deadline) {
      if (this.sessions.get(workerId) !== session) return "exit";
      if (Date.now() - session.info.lastOutputAt >= idleMs) return "idle";
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    return this.sessions.get(workerId) === session ? "timed_out" : "exit";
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
