import { StringDecoder } from "node:string_decoder";

/**
 * 终端交互层：裸模式读输入（识别 bracketed paste）+ 极简 ANSI 输出。
 * 不引 UI 框架：Orca 把 agent 跑在 PTY 里，并会用 bracketed paste 粘贴多行指令，
 * 因此输入解析必须自己处理粘贴帧，不能让粘贴里的换行提前提交。
 */

const useColor = !process.env.NO_COLOR && process.env.TERM !== "dumb";
const paint = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);

export const color = {
  dim: paint("2"),
  bold: paint("1"),
  cyan: paint("36"),
  green: paint("32"),
  red: paint("31"),
  yellow: paint("33"),
  gray: paint("90")
};

export function out(text: string): void {
  process.stdout.write(text);
}

export function line(text = ""): void {
  out(`${text}\n`);
}

export class InputReader {
  private buffer = "";
  private paste: string | null = null;
  private esc: string | null = null;
  private skipNext = false;
  private readonly lines: string[] = [];
  private lineWaiters: Array<(value: string | null) => void> = [];
  private keyWaiter: ((key: string) => void) | null = null;
  private closed = false;
  private readonly decoder = new StringDecoder("utf8");

  /** Ctrl+C：中断当前轮次（由主循环接 AbortController） */
  onInterrupt: (() => void) | null = null;

  start(): void {
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", (chunk: Buffer) => this.feed(this.decoder.write(chunk)));
    process.stdin.on("end", () => this.close());
  }

  stop(): void {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
  }

  /** 等待一条已提交的输入；stdin 结束返回 null */
  nextLine(): Promise<string | null> {
    const ready = this.lines.shift();
    if (ready !== undefined) return Promise.resolve(ready);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.lineWaiters.push(resolve));
  }

  /** 等待单个按键（审批用）；Ctrl+C 以 "\x03" 返回 */
  nextKey(): Promise<string> {
    return new Promise((resolve) => {
      this.keyWaiter = resolve;
    });
  }

  /** 丢弃排队中的输入（切换模式时用） */
  drain(): void {
    this.lines.length = 0;
    this.buffer = "";
  }

  private close(): void {
    this.closed = true;
    const waiters = this.lineWaiters;
    this.lineWaiters = [];
    for (const resolve of waiters) resolve(null);
  }

  private deliver(text: string): void {
    const waiter = this.lineWaiters.shift();
    if (waiter) waiter(text);
    else this.lines.push(text);
  }

  private feed(text: string): void {
    for (const ch of text) {
      if (this.skipNext) {
        this.skipNext = false;
        continue;
      }
      if (this.esc !== null) {
        this.esc += ch;
        // CSI（ESC [ 参数… 终止字节）：参数与中间字节都 < 0x40，只有终止字节收尾；
        // 非 CSI（ESC O x 之类）两字节即结束，再吞掉一个后续字节。
        const isCsi = this.esc.length >= 2 && this.esc[1] === "[";
        const done = isCsi ? this.esc.length >= 3 && ch >= "@" && ch <= "~" : this.esc.length >= 2;
        if (done) {
          const seq = this.esc;
          this.esc = null;
          if (seq === "\x1b[200~") this.paste = "";
          else if (seq === "\x1b[201~") this.endPaste();
          else if (!isCsi) this.skipNext = true;
        }
        continue;
      }
      if (ch === "\x1b") {
        this.esc = "\x1b";
        continue;
      }
      if (this.paste !== null) {
        this.paste += ch === "\r" ? "\n" : ch;
        continue;
      }
      if (this.keyWaiter) {
        const resolve = this.keyWaiter;
        this.keyWaiter = null;
        if (ch === "\x03") this.onInterrupt?.();
        resolve(ch);
        continue;
      }
      if (ch === "\r" || ch === "\n") {
        const text = this.buffer;
        this.buffer = "";
        out("\n");
        this.deliver(text);
      } else if (ch === "\x03") {
        out("^C\n");
        this.onInterrupt?.();
      } else if (ch === "\x04") {
        if (this.buffer.length === 0) this.close();
      } else if (ch === "\x7f" || ch === "\b") {
        if (this.buffer.length > 0) {
          this.buffer = this.buffer.slice(0, -1);
          out("\b \b");
        }
      } else if (ch >= " ") {
        this.buffer += ch;
        out(ch);
      }
    }
  }

  private endPaste(): void {
    const pasted = this.paste ?? "";
    this.paste = null;
    this.buffer += pasted;
    const lineCount = pasted.split("\n").length;
    out(color.dim(lineCount > 1 ? `⟪粘贴 ${lineCount} 行⟫` : pasted));
  }
}

/** 非 TTY：一次性读完 stdin 作为单条指令（脚本 / 管道场景） */
export async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}
