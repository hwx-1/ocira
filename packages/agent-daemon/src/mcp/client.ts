import { spawn, type ChildProcess } from "node:child_process";
import { LineProtocolParser } from "../plugin-runtime/protocol.js";
import type { McpServerConfig, McpToolDefinition, McpToolResult } from "./types.js";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** 最小 MCP JSON-RPC 2.0 stdio 客户端；一行一条消息，不输出日志到 stdout。 */
export class McpStdioClient {
  private child?: ChildProcess;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private parser?: LineProtocolParser;
  private stderr = "";

  constructor(
    private readonly config: McpServerConfig,
    private readonly onExit?: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void
  ) {}

  public async start(): Promise<void> {
    if (this.child && this.child.exitCode === null) return;
    if (!this.config.command || this.config.command.includes("\0")) throw new Error("MCP command 不能为空");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      LANG: process.env.LANG ?? "en_US.UTF-8"
    };
    for (const [key, value] of Object.entries(this.config.env ?? {})) {
      if (key === "*" || key === "NODE_OPTIONS") {
        throw new Error(`禁止通过 MCP 配置继承 ${key}`);
      }
      // 只传入配置中显式写出的值；绝不从 process.env 自动合并 API key/token。
      env[key] = String(value);
    }
    this.child = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.config.cwd,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.parser = new LineProtocolParser((message) => this.onMessage(message));
    this.parser.onProtocolError = (message) => {
      this.rejectAll(new Error(`MCP 协议错误: ${message}`));
      this.stop();
    };
    this.child.stdout?.on("data", (chunk) => this.parser?.push(chunk));
    this.child.stderr?.on("data", (chunk) => {
      this.stderr = `${this.stderr}${String(chunk)}`.slice(-4000);
    });
    this.child.on("exit", (code, signal) => {
      const detail = `MCP Server 退出 (${code ?? signal})${this.stderr ? `: ${this.stderr.slice(-400)}` : ""}`;
      this.rejectAll(new Error(detail));
      this.onExit?.(code, signal, this.stderr.slice(-1000));
    });
    this.child.on("error", (error) => this.rejectAll(error));

    await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "myagent", version: "2.0.0" }
    }, this.config.timeoutMs ?? 15_000);
    this.notify("notifications/initialized", {});
  }

  public listTools(): Promise<{ tools: McpToolDefinition[] }> {
    return this.request("tools/list", {}, this.config.timeoutMs ?? 15_000) as Promise<{ tools: McpToolDefinition[] }>;
  }

  public callTool(name: string, args: unknown, timeoutMs = 60_000, signal?: AbortSignal): Promise<McpToolResult> {
    return this.request("tools/call", { name, arguments: args }, timeoutMs, signal) as Promise<McpToolResult>;
  }

  public stop(): void {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, 1500).unref();
    this.rejectAll(new Error("MCP Server 已停止"));
    this.child = undefined;
  }

  public isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null);
  }

  public pid(): number | undefined {
    return this.child?.pid;
  }

  private request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (!this.child?.stdin?.writable) return Promise.reject(new Error("MCP Server 未运行"));
    if (signal?.aborted) return Promise.reject(new Error("MCP 调用已取消"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error(`MCP 请求超时: ${method}`));
      }, timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        // MCP 取消通知是 best-effort；若 Server 不响应，任务仍能解除等待。
        this.notify("notifications/cancelled", { requestId: id, reason: "user-cancelled" });
        reject(new Error("MCP 调用已取消"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
        timer
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(message: Record<string, unknown>): void {
    this.child?.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private onMessage(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const message = value as { id?: number; result?: unknown; error?: { message?: string }; jsonrpc?: string };
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message ?? "MCP 协议错误"));
    else pending.resolve(message.result);
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

/** 仅供测试/诊断：确认协议版本常量不会被误用为插件 IPC 版本。 */
export const MCP_SUPPORTED_PROTOCOL = "2025-06-18";
