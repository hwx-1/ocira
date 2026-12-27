import { hasBundledNode, markNodeReady, nodeHandshakeBudget, pluginNodeExecutable, pluginNodeFlags } from "../plugin-runtime/executor.js";
import path from "node:path";
import { commonBinDirs } from "../model-pool/local-agents/discovery.js";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import { resolvePluginEntry, spawnIsolatedPlugin } from "../plugin-runtime/isolation.js";
import { LineProtocolParser } from "../tools/line-protocol.js";
import type { McpClient, McpServerConfig, McpToolDefinition, McpToolResult } from "./types.js";

function resolveExecutable(name: string) {
  if (path.isAbsolute(name)) return fs.realpathSync(name);
  if (name.includes("/") || name.includes("\\")) throw new Error("MCP 命令需使用绝对路径或程序名");
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter), ...commonBinDirs()];
  for (const dir of dirs.filter(p => path.isAbsolute(p))) {
    const file = path.join(dir, process.platform === "win32" && !name.endsWith(".exe") ? name + ".exe" : name);
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return fs.realpathSync(file);
  }
  throw new Error("未找到 MCP 可执行文件 " + name);
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** 最小 MCP JSON-RPC 2.0 stdio 客户端；一行一条消息，不输出日志到 stdout。 */
export class McpStdioClient implements McpClient {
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
    const { command, cwd, args = [], env } = this.config;
    const bundled = hasBundledNode() && /^(node|node\.exe)$/i.test(command);
    const executable = bundled || this.config.managedNodeRoot ? pluginNodeExecutable() : resolveExecutable(command);
    const argv = [...args];
    const code: string[] = [];
    // cwd is for locating an explicitly supplied entry only. It is never a read grant.
    const node = /^(node|node\.exe)$/i.test(path.basename(executable)) || bundled;
    if (this.config.managedNodeRoot) {
      if (!node || argv.length !== 1) throw new Error("受管 MCP 必须使用 Node 单入口");
      const root = fs.realpathSync(this.config.managedNodeRoot);
      argv[0] = resolvePluginEntry(root, argv[0]);
      code.push(root);
    } else if (argv.length && !argv[0].startsWith("-") && /\.(?:[cm]?js|py|rb)$/i.test(argv[0])) {
      const entry = fs.realpathSync(path.resolve(cwd ?? process.cwd(), argv[0]));
      if (!fs.statSync(entry).isFile()) throw new Error("MCP 入口必须是普通文件");
      code.push(entry);
      argv[0] = entry;
    }
    if (node) {
      if (argv[0]?.startsWith("-") && !["-e", "--eval"].includes(argv[0])) throw new Error("MCP Node 启动参数未授权");
      argv.unshift(...pluginNodeFlags(code));
    }
    this.child = spawnIsolatedPlugin({ executable, args: argv, code, env });
    this.parser = new LineProtocolParser((message) => this.onMessage(message));
    this.parser.onProtocolError = (message) => {
      this.rejectAll(new Error(`MCP 协议错误: ${message}`));
      this.stop();
    };
    this.child.stdin?.on("error", error => this.rejectAll(error));
    this.child.stdout?.setEncoding("utf8");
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
      protocolVersion: MCP_SUPPORTED_PROTOCOL,
      capabilities: {},
      clientInfo: { name: "myagent", version: "2.0.0" }
    }, this.config.timeoutMs ?? (bundled ? nodeHandshakeBudget(15_000) : 15_000));
    if (bundled) markNodeReady();
    this.notify("notifications/initialized", {});
  }

  public async listTools(): Promise<{ tools: McpToolDefinition[] }> {
    return listAllTools((cursor, ms) => this.request("tools/list", cursor ? { cursor } : {}, ms),
      this.config.timeoutMs ?? 15_000);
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

export async function listAllTools(request: (cursor: string | undefined, remaining: number) => Promise<unknown>,
  timeoutMs: number): Promise<{ tools: McpToolDefinition[] }> {
  const tools: McpToolDefinition[] = [];
  const cursors = new Set<string>();
  const deadline = Date.now() + timeoutMs;
  let cursor: string | undefined;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("MCP 工具发现超时");
    const page = await request(cursor, remaining) as {
      tools: McpToolDefinition[]; nextCursor?: string;
    };
    if (!Array.isArray(page?.tools) || page.tools.some(t => !t || typeof t.name !== "string" || !t.name)) {
      throw new Error("MCP 工具列表格式无效");
    }
    if (tools.length + page.tools.length > 4096) throw new Error("MCP 工具数量超出上限");
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (!cursor) return { tools };
    if (typeof cursor !== "string" || cursors.has(cursor) || cursors.size >= 127) {
      throw new Error("MCP 工具列表分页异常");
    }
    cursors.add(cursor);
  }
}
