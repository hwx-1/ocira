import { markNodeReady, nodeHandshakeBudget, pluginNodeExecutable, pluginNodeFlags } from "./executor.js";
import fs from "node:fs";
import path from "node:path";
import {
  PLUGIN_IPC_PROTOCOL_VERSION,
  PluginIpcRequestSchema,
  type PluginIpcRequest,
  type PluginIpcResponse,
  type PluginManifest
} from "@myagent/protocol-sdk/plugin-kernel";
import { isolatedCodePath, spawnIsolatedPlugin } from "./isolation.js";
import { LineProtocolParser, type PluginHostAdapter } from "./protocol.js";

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface PluginProcessHostOptions {
  pluginId: string;
  manifest: PluginManifest;
  entry: string;
  adapter: PluginHostAdapter;
  capabilities?: string[];
  /** Additional code directory for the embedded DSH adapter. Never a workspace. */
  packageCode?: string;
  /** Safe user-saved vault environment variables (never host secrets). */
  env?: Record<string, string>;
  /** Non-secret declarative configSchema values from local 0600 store. */
  pluginConfig?: Record<string, string | boolean>;
  timeoutMs?: number;
  maxRestarts?: number;
  now?: () => number;
}

/**
 * 一个插件一个进程。所有 Daemon 能力都是 plugin.callHost 请求，
 * 子进程不会获得 Daemon 服务对象；崩溃由调用方决定是否重启。
 */
export class PluginProcessHost {
  private child?: ReturnType<typeof spawnIsolatedPlugin>;
  private pending = new Map<string, PendingCall>();
  private parser?: LineProtocolParser;
  private nextId = 1;
  private stopRequested = false;
  private restartCount = 0;
  private startedAt?: number;
  private lastExitCode?: number | null;
  private lastError?: string;

  constructor(private readonly options: PluginProcessHostOptions) {}

  public async start(): Promise<void> {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) return;
    this.stopRequested = false;
    if (!fs.existsSync(this.options.entry)) throw new Error(`插件入口不存在: ${this.options.entry}`);
    const entry = fs.realpathSync(this.options.entry);
    const code = [path.dirname(entry)];
    if (this.options.packageCode) code.push(fs.realpathSync(this.options.packageCode));
    this.child = spawnIsolatedPlugin({
      executable: pluginNodeExecutable(), code,
      args: [...pluginNodeFlags(code), entry],
      ...(this.options.env && Object.keys(this.options.env).length ? { env: this.options.env } : {})
    });
    this.startedAt = Date.now();
    this.parser = new LineProtocolParser((message) => void this.onMessage(message));
    const child = this.child;
    this.parser.onProtocolError = reason => {
      this.lastError = reason;
      this.rejectAll(new Error(reason));
      child.kill("SIGKILL");
    };
    this.child.stdout?.on("data", (chunk) => this.parser?.push(chunk));
    let stderr = "";
    this.child.stderr?.on("data", (chunk) => {
      stderr = `${stderr}${String(chunk)}`.slice(-4000);
    });
    this.child.on("exit", (code, signal) => {
      this.lastExitCode = code;
      if (!this.stopRequested) this.lastError = `插件进程退出 (${code ?? signal})`;
      this.rejectAll(new Error(`插件进程退出 (${code ?? signal})${stderr ? `: ${stderr.slice(-500)}` : ""}`));
      this.options.adapter.onExit?.(code, signal);
    });
    this.child.on("error", (error) => {
      this.lastError = error.message;
      this.rejectAll(error);
    });
    this.child.stdin?.on("error", error => this.rejectAll(error));
    try {
      const hello = await this.call("plugin.hello", {
        protocol: PLUGIN_IPC_PROTOCOL_VERSION,
        pluginId: this.options.pluginId,
        capabilities: this.options.capabilities ?? [],
        manifest: this.options.manifest,
        ...(this.options.pluginConfig && Object.keys(this.options.pluginConfig).length
          ? { config: this.options.pluginConfig }
          : {})
      }, this.options.timeoutMs ?? nodeHandshakeBudget(10_000)) as { protocol?: number; ok?: boolean };
      if (!hello?.ok || hello.protocol !== PLUGIN_IPC_PROTOCOL_VERSION) throw new Error("插件握手失败：协议不兼容");
      markNodeReady();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      await this.stop();
      throw error;
    }
  }

  public codePath(file: string): string {
    if (!this.child) throw new Error("插件进程未启动");
    return isolatedCodePath(this.child, file);
  }

  public call(method: string, params?: unknown, timeoutMs = 30_000, correlationId?: string, signal?: AbortSignal): Promise<unknown> {
    if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null || !this.child.stdin?.writable) {
      return Promise.reject(new Error("插件进程未运行"));
    }
    const id = `host-${this.nextId++}`;
    const request: PluginIpcRequest = { protocol: PLUGIN_IPC_PROTOCOL_VERSION, id, method, params, correlationId };
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(signal!.reason);
      };
      const cleanup = () => signal?.removeEventListener("abort", abort);
      const timer = setTimeout(() => {
        cleanup();
        this.pending.delete(id);
        reject(new Error(`插件调用超时: ${method}`));
      }, timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, {
        resolve: value => { cleanup(); resolve(value); },
        reject: error => { cleanup(); reject(error); },
        timer
      });
      this.child!.stdin!.write(`${JSON.stringify(request)}\n`);
    });
  }

  public async stop(): Promise<void> {
    this.stopRequested = true;
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    try {
      await this.call("plugin.shutdown", {}, 1000);
    } catch {
      // 无响应则直接终止。
    }
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await Promise.race([
      new Promise<void>((resolve) => child.once("exit", () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 1500))
    ]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    this.rejectAll(new Error("插件已停止"));
    this.child = undefined;
  }

  public snapshot() {
    return {
      pid: this.child?.pid,
      startedAt: this.startedAt,
      lastExitCode: this.lastExitCode,
      lastError: this.lastError,
      restartCount: this.restartCount,
      running: Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null),
      stopRequested: this.stopRequested
    };
  }

  private async onMessage(message: unknown): Promise<void> {
    if (!message || typeof message !== "object") return;
    const value = message as Partial<PluginIpcResponse & PluginIpcRequest> & { method?: string };
    if (value.protocol !== PLUGIN_IPC_PROTOCOL_VERSION) {
      this.lastError = "IPC 协议版本不匹配";
      return;
    }
    if (value.id !== undefined && value.method === undefined) {
      const pending = this.pending.get(String(value.id));
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(String(value.id));
      if (value.error) pending.reject(new Error(`${value.error.code}: ${value.error.message}`));
      else pending.resolve(value.result);
      return;
    }
    if (typeof value.method !== "string" || value.id === undefined) return;
    const parsed = PluginIpcRequestSchema.safeParse(value);
    if (!parsed.success) {
      this.parser?.onProtocolError?.("插件请求格式错误");
      return;
    }
    const request = parsed.data;
    let result: unknown;
    let error: PluginIpcResponse["error"];
    try {
      if (value.method.startsWith("capability.")) {
        result = await this.options.adapter.onCapability({ ...request, method: value.method.slice("capability.".length) });
      } else if (value.method.startsWith("register.")) {
        if (!this.options.adapter.onRegister) throw new Error("UNKNOWN_METHOD: 当前插件不允许注册运行时能力");
        result = await this.options.adapter.onRegister!(request);
      } else if (value.method === "event.emit") {
        const params = request.params as { event?: string; payload?: unknown } | undefined;
        this.options.adapter.onEvent?.(String(params?.event ?? ""), params?.payload);
        result = { delivered: true };
      } else {
        throw new Error(`UNKNOWN_METHOD: ${value.method}`);
      }
    } catch (caught) {
      error = {
        code: "UNAUTHORIZED",
        message: caught instanceof Error ? caught.message.slice(0, 2000) : String(caught).slice(0, 2000)
      };
    }
    const response: PluginIpcResponse = { protocol: PLUGIN_IPC_PROTOCOL_VERSION, id: request.id, result, error };
    this.child?.stdin?.write(`${JSON.stringify(response)}\n`);
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
