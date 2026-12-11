import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  PLUGIN_IPC_PROTOCOL_VERSION,
  type PluginIpcRequest,
  type PluginIpcResponse,
  type PluginManifest
} from "@myagent/protocol-sdk/plugin-kernel";
import { buildPluginEnv } from "./broker.js";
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
  nodeExecutable?: string;
  /** 例如 tsx 的 --import loader；生产编译插件通常不需要。 */
  nodeArgs?: string[];
  cwd?: string;
  /** 额外 Node 权限参数；测试可关闭以验证纯代理行为。 */
  nodePermissionArgs?: string[];
  timeoutMs?: number;
  maxRestarts?: number;
  now?: () => number;
}

/**
 * 一个插件一个进程。所有 Daemon 能力都是 plugin.callHost 请求，
 * 子进程不会获得 Daemon 服务对象；崩溃由调用方决定是否重启。
 */
export class PluginProcessHost {
  private child?: ChildProcess;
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
    if (this.child && this.child.exitCode === null) return;
    this.stopRequested = false;
    const entry = path.resolve(this.options.entry);
    if (!fs.existsSync(entry)) throw new Error(`插件入口不存在: ${entry}`);
    const declaredEnv = this.options.manifest.permissions.find((p) => p.permission === "env.read")?.envKeys ?? [];
    const permissionArgs = this.options.nodePermissionArgs ?? this.buildNodePermissionArgs();
    this.child = spawn(this.options.nodeExecutable ?? process.execPath, [...(this.options.nodeArgs ?? []), ...permissionArgs, entry], {
      cwd: this.options.cwd ?? path.dirname(entry),
      env: buildPluginEnv(declaredEnv),
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: false
    });
    this.startedAt = Date.now();
    this.parser = new LineProtocolParser((message) => void this.onMessage(message));
    this.child.stdout?.on("data", (chunk) => this.parser?.push(chunk));
    let stderr = "";
    this.child.stderr?.on("data", (chunk) => {
      stderr = `${stderr}${String(chunk)}`.slice(-4000);
    });
    this.child.on("exit", (code, signal) => {
      this.lastExitCode = code;
      this.rejectAll(new Error(`插件进程退出 (${code ?? signal})${stderr ? `: ${stderr.slice(-500)}` : ""}`));
      this.options.adapter.onExit?.(code, signal);
    });
    this.child.on("error", (error) => {
      this.lastError = error.message;
      this.rejectAll(error);
    });
    await this.call("plugin.hello", {
      protocol: PLUGIN_IPC_PROTOCOL_VERSION,
      pluginId: this.options.pluginId,
      manifest: this.options.manifest
    }, this.options.timeoutMs ?? 10_000);
  }

  public call(method: string, params?: unknown, timeoutMs = 30_000): Promise<unknown> {
    if (!this.child || this.child.exitCode !== null || !this.child.stdin?.writable) {
      return Promise.reject(new Error("插件进程未运行"));
    }
    const id = `host-${this.nextId++}`;
    const request: PluginIpcRequest = { protocol: PLUGIN_IPC_PROTOCOL_VERSION, id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`插件调用超时: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin!.write(`${JSON.stringify(request)}\n`);
    });
  }

  public async stop(): Promise<void> {
    this.stopRequested = true;
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    try {
      await this.call("plugin.shutdown", {}, 1000);
    } catch {
      // 无响应则直接终止。
    }
    if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.race([
      new Promise<void>((resolve) => child.once("exit", () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 1500))
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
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
      running: Boolean(this.child && this.child.exitCode === null),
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
    const request = value as PluginIpcRequest;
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

  private buildNodePermissionArgs(): string[] {
    const args: string[] = [];
    const reads = new Set<string>([path.dirname(this.options.entry)]);
    const writes = new Set<string>();
    for (const permission of this.options.manifest.permissions) {
      if (permission.permission === "file.read") for (const p of permission.paths ?? []) reads.add(p);
      if (permission.permission === "file.write") for (const p of permission.paths ?? []) writes.add(p);
    }
    // Node 22 权限模型：allow-fs-read/write 必须与 --permission 同时使用。
    args.push("--permission");
    if (reads.size) args.push(`--allow-fs-read=${[...reads].join(path.delimiter)}`);
    if (writes.size) args.push(`--allow-fs-write=${[...writes].join(path.delimiter)}`);
    if (this.options.manifest.permissions.some((p) => p.permission === "process.spawn")) {
      args.push("--allow-child-process");
    }
    return args;
  }
}
