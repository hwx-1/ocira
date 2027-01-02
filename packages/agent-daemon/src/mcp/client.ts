import { reviewedStdioArgs } from "@myagent/protocol-sdk/plugin-kernel";
import {
  answerMcpRequest,
  extractServerCapabilities,
  initializeMcp,
  listAllPrompts,
  listAllResources,
  listAllResourceTemplates,
  listAllTools,
  negotiateMcp,
  parseMcpMessage,
  parseMcpPromptGetResult,
  parseMcpResourceReadResult,
  parseMcpToolResult
} from "./protocol.js";
export { listAllTools, MCP_SUPPORTED_PROTOCOL } from "./protocol.js";
import { hasBundledNode, markNodeReady, nodeHandshakeBudget, pluginNodeExecutable, pluginNodeFlags } from "../plugin-runtime/executor.js";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { commonBinDirs } from "../model-pool/local-agents/discovery.js";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { resolvePluginEntry, spawnIsolatedPlugin } from "../plugin-runtime/isolation.js";
import { LineProtocolParser } from "../tools/line-protocol.js";
import type {
  McpClient,
  McpPromptDefinition,
  McpPromptGetResult,
  McpResourceDefinition,
  McpResourceReadResult,
  McpResourceTemplateDefinition,
  McpRoot,
  McpServerCapabilities,
  McpServerConfig,
  McpToolDefinition,
  McpToolResult
} from "./types.js";

const HOST_ALLOWED_ENV_KEYS = new Set([
  "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TMP", "TEMP",
  "SHELL", "TERM", "COLORTERM", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "npm_config_registry",
  "SystemRoot", "WINDIR", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ComSpec", "PATHEXT"
]);

/** Clean host environment for desktop-user-approved CLI MCP servers (npx/uvx):
 * preserves tool resolution & OS proxies while stripping all daemon secrets/API keys. */
function buildApprovedHostEnv(explicit?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of HOST_ALLOWED_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string") env[key] = value;
  }
  const existingPath = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const mergedPath = [...new Set([...existingPath, ...commonBinDirs().filter(p => path.isAbsolute(p))])];
  env.PATH = mergedPath.join(path.delimiter);
  if (!env.HOME) env.HOME = os.homedir();
  if (explicit) {
    for (const [key, value] of Object.entries(explicit)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === "string" && !value.includes("\0")) {
        env[key] = value;
      }
    }
  }
  return env;
}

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
  private serverCaps: McpServerCapabilities = {};
  private readonly roots: McpRoot[];
  public onToolsChanged?: () => void;

  constructor(
    private readonly config: McpServerConfig,
    private readonly onExit?: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void
  ) {
    if (config.roots?.length) {
      this.roots = [...config.roots];
    } else if (config.hostProcess === true && config.cwd && fs.statSync(config.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      const resolved = fs.realpathSync(config.cwd);
      this.roots = [{ uri: pathToFileURL(resolved).href, name: path.basename(resolved) || resolved }];
    } else {
      this.roots = [];
    }
  }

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
      if (!node || !argv[0] || command !== "node") throw new Error("受管 MCP 必须使用 Node 单入口");
      reviewedStdioArgs(argv.slice(1));
      const root = fs.realpathSync(this.config.managedNodeRoot);
      argv[0] = resolvePluginEntry(root, argv[0]);
      code.push(root);
    } else if (argv.length && !argv[0].startsWith("-") && /\.(?:[cm]?js|py|rb)$/i.test(argv[0])) {
      const entry = fs.realpathSync(path.resolve(cwd ?? process.cwd(), argv[0]));
      if (!fs.statSync(entry).isFile()) throw new Error("MCP 入口必须是普通文件");
      code.push(entry);
      argv[0] = entry;
    }
    const hostApproved = this.config.hostProcess === true && !this.config.managedNodeRoot;
    if (hostApproved) {
      const safeCwd = cwd && fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory() ? cwd : os.tmpdir();
      this.child = spawn(executable, argv, {
        cwd: safeCwd,
        env: buildApprovedHostEnv(env),
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } else {
      if (node) {
        if (argv[0]?.startsWith("-") && !["-e", "--eval"].includes(argv[0])) throw new Error("MCP Node 启动参数未授权");
        argv.unshift(...pluginNodeFlags(code));
      }
      this.child = spawnIsolatedPlugin({ executable, args: argv, code, env });
    }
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

    const info = await this.request("initialize", initializeMcp({ hasRoots: this.roots.length > 0 }),
      this.config.timeoutMs ?? (bundled ? nodeHandshakeBudget(15_000) : 15_000));
    negotiateMcp(info, "stdio");
    this.serverCaps = extractServerCapabilities(info);
    if (bundled) markNodeReady();
    this.notify("notifications/initialized", {});
  }

  public capabilities(): McpServerCapabilities {
    return { ...this.serverCaps };
  }

  public async listTools(): Promise<{ tools: McpToolDefinition[] }> {
    return listAllTools((cursor, ms) => this.request("tools/list", cursor ? { cursor } : {}, ms),
      this.config.timeoutMs ?? 15_000);
  }

  public async listResources(): Promise<{ resources: McpResourceDefinition[] }> {
    if (!this.serverCaps.resources) return { resources: [] };
    return listAllResources((cursor, ms) => this.request("resources/list", cursor ? { cursor } : {}, ms),
      this.config.timeoutMs ?? 15_000);
  }

  public async listResourceTemplates(): Promise<{ resourceTemplates: McpResourceTemplateDefinition[] }> {
    if (!this.serverCaps.resources) return { resourceTemplates: [] };
    return listAllResourceTemplates((cursor, ms) => this.request("resources/templates/list", cursor ? { cursor } : {}, ms),
      this.config.timeoutMs ?? 15_000);
  }

  public readResource(uri: string, timeoutMs = 30_000, signal?: AbortSignal): Promise<McpResourceReadResult> {
    if (!this.serverCaps.resources) return Promise.reject(new Error("该 MCP 服务未声明支持 Resources 能力"));
    return this.request("resources/read", { uri }, timeoutMs, signal).then(parseMcpResourceReadResult);
  }

  public async listPrompts(): Promise<{ prompts: McpPromptDefinition[] }> {
    if (!this.serverCaps.prompts) return { prompts: [] };
    return listAllPrompts((cursor, ms) => this.request("prompts/list", cursor ? { cursor } : {}, ms),
      this.config.timeoutMs ?? 15_000);
  }

  public getPrompt(
    name: string,
    args: Record<string, string> | undefined,
    timeoutMs = 30_000,
    signal?: AbortSignal
  ): Promise<McpPromptGetResult> {
    if (!this.serverCaps.prompts) return Promise.reject(new Error("该 MCP 服务未声明支持 Prompts 能力"));
    return this.request("prompts/get", args && Object.keys(args).length ? { name, arguments: args } : { name }, timeoutMs, signal)
      .then(parseMcpPromptGetResult);
  }

  public callTool(name: string, args: unknown, timeoutMs = 60_000, signal?: AbortSignal): Promise<McpToolResult> {
    return this.request("tools/call", { name, arguments: args }, timeoutMs, signal).then(parseMcpToolResult);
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
        if (method !== "initialize") this.notify("notifications/cancelled", { requestId: id, reason: "timeout" });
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
    let message: ReturnType<typeof parseMcpMessage>;
    try { message = parseMcpMessage(value); }
    catch (err) {
      this.parser?.onProtocolError?.((err as Error).message);
      return;
    }
    if (message.kind === "notification") {
      if (message.method === "notifications/tools/list_changed") {
        this.onToolsChanged?.();
      }
      return;
    }
    if (message.kind === "request") {
      if (this.config.current?.() !== false) this.write(answerMcpRequest(message, { roots: this.roots }));
      return;
    }
    if (message.kind !== "reply" || typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error) pending.reject(new Error(message.error));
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
