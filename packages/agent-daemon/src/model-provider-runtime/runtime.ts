import { bindUpstream, type UpstreamPolicy } from "./upstream.js";
import type { ProviderEndpointConfig } from "./protocol.js";
import { spawnIsolatedPlugin } from "../plugin-runtime/isolation.js";
import { markNodeReady, nodeHandshakeBudget, pluginNodeExecutable, pluginNodeFlags } from "../plugin-runtime/executor.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  MODEL_PROVIDER_PROTOCOL_VERSION,
  ProviderErrorCodeSchema,
  ProviderGenerateParamsSchema,
  ProviderModelSchema,
  ProviderProbeResultSchema,
  ProviderStreamEventSchema,
  redactProviderText,
  normalizeProviderError,
  type ProviderErrorCode,
  type ProviderGenerateParams,
  type ProviderModel,
  type ProviderProbeResult,
  type ProviderStreamEvent,
  type ProviderUsage
} from "./protocol.js";

const ENV_ALLOWLIST = new Set([
  "PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "NODE_ENV",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"
]);

const SENSITIVE_ENV = /(token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|session|cookie|authorization|cloud|e2ee|myagent|openai|anthropic|google|gemini|aws|azure|bedrock|deepseek|mistral|groq|xai)/i;

export interface ProviderChildConfig {
  providerId: string;
  entry: string;
  /** 仅允许非敏感键；API Key 应通过 invoke 配置句柄或显式 secret 传入。 */
  env?: Record<string, string>;
  /** 额外允许读取的目录；入口所在目录始终可读。 */
  readRoots?: string[];
  /** 握手后仅发送给该 Provider 的端点配置；不要把 Daemon 全局设置放入其中。 */
  providerConfig?: unknown;
  upstream?: UpstreamPolicy;
  /** 错误脱敏需要遮蔽的该 Provider 自身凭据。 */
  secrets?: string[];
  requestTimeoutMs?: number;
  probeTimeoutMs?: number;
  maxBufferBytes?: number;
  now?: () => number;
}

interface PendingRequest {
  input: unknown;
  stream?: AbortController;
  resolve: (value: unknown) => void;
  reject: (error: ProviderRuntimeError) => void;
  timer?: NodeJS.Timeout;
  onEvent?: (event: ProviderStreamEvent) => void;
  method: string;
  secrets: string[];
  correlationId?: string;
}

interface IpcFrame {
  protocol?: number;
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  event?: unknown;
  error?: { code?: string; message?: string; data?: unknown };
}

export class ProviderRuntimeError extends Error {
  public readonly code: ProviderErrorCode;
  public readonly providerId?: string;
  public readonly retryable: boolean;

  constructor(code: ProviderErrorCode, message: string, providerId?: string, cause?: unknown, readonly retryAfterMs?: number) {
    super(message, { cause });
    this.name = "ProviderRuntimeError";
    this.code = code;
    this.providerId = providerId;
    this.retryable = code === "TIMEOUT" || code === "UNAVAILABLE" || code === "RATE_LIMITED" || code === "UPSTREAM_ERROR";
  }
}

/** 子进程环境白名单；显式拒绝敏感名称，避免继承 Daemon 云会话和其他厂商 Key。 */
export function buildProviderChildEnv(explicit: Record<string, string> = {}, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    if (SENSITIVE_ENV.test(key)) continue;
    if (base[key] !== undefined) env[key] = base[key]!;
  }
  env.PATH ??= "/usr/bin:/bin";
  env.HOME ??= base.HOME ?? "/tmp";
  env.TMPDIR ??= base.TMPDIR ?? "/tmp";
  env.NODE_ENV = "production";
  for (const [key, value] of Object.entries(explicit)) {
    if (key === "*" || SENSITIVE_ENV.test(key)) {
      throw new ProviderRuntimeError("UNAUTHORIZED", `禁止向 Provider 传递敏感环境变量: ${key}`);
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new ProviderRuntimeError("INVALID_PARAMS", "非法环境变量名");
    env[key] = value;
  }
  return env;
}

/**
 * 一个 Provider 一个进程。stdout 只允许 NDJSON 协议；stderr 仅保留脱敏尾部。
 * 第三方代码无法取得 Daemon 内存对象、云会话或其他 Provider 的 secret。
 */
export class ProviderChild {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<string, PendingRequest>();
  private buffer = "";
  private stderr = "";
  private upstream?: ReturnType<typeof bindUpstream>["send"];
  private secrets: string[] = [];
  private startedAt?: number;
  private lastExitCode?: number | null;
  private exitPromise?: Promise<void>;
  private stopping = false;
  private _healthy = false;

  constructor(public readonly config: ProviderChildConfig) {
    for (const secret of config.secrets ?? []) this.addSecret(secret);
    const configured = config.providerConfig as { apiKey?: unknown } | undefined;
    if (typeof configured?.apiKey === "string") this.addSecret(configured.apiKey);
  }

  public get healthy(): boolean {
    return this._healthy && Boolean(this.child && this.child.exitCode === null);
  }

  public get pid(): number | undefined {
    return this.child?.pid;
  }

  public snapshot() {
    return {
      providerId: this.config.providerId,
      running: Boolean(this.child && this.child.exitCode === null),
      healthy: this.healthy,
      pid: this.pid,
      startedAt: this.startedAt,
      lastExitCode: this.lastExitCode,
      lastError: this.lastError
    };
  }

  private lastError?: string;

  public addSecret(secret: string | undefined): void {
    if (secret && secret.length >= 4 && !this.secrets.includes(secret)) this.secrets.push(secret);
  }

  public async start(): Promise<void> {
    if (this.healthy) return;
    const entry = path.resolve(this.config.entry);
    if (!fs.existsSync(entry)) throw new ProviderRuntimeError("INVALID_PARAMS", "Provider 入口不存在", this.config.providerId);
    this.stopping = false;
    this.lastError = undefined;
    const code = [...new Set([path.dirname(entry), ...(this.config.readRoots ?? [])].map(p => fs.realpathSync(p)))];
    const env = buildProviderChildEnv(this.config.env, {});
    const child = spawnIsolatedPlugin({
      executable: pluginNodeExecutable(), code,
      env: Object.fromEntries(Object.keys(this.config.env ?? {}).map(k => [k, env[k]])),
      args: [...pluginNodeFlags(code), fs.realpathSync(entry)]
    });
    this.child = child;
    this.startedAt = this.config.now?.() ?? Date.now();
    this.exitPromise = new Promise<void>((resolve) => child.once("exit", (code, signal) => {
      this.lastExitCode = code;
      this._healthy = false;
      const detail = redactProviderText(this.stderr.slice(-800), this.secrets);
      this.lastError = code === 0 && this.stopping ? undefined : `Provider 退出 (${code ?? signal})${detail ? `: ${detail}` : ""}`;
      this.rejectAll(new ProviderRuntimeError("UNAVAILABLE", this.lastError ?? "Provider 进程已退出", this.config.providerId));
      resolve();
    }));
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-4000);
    });
    child.on("error", (error) => {
      this.lastError = redactProviderText(error.message, this.secrets);
      this.rejectAll(new ProviderRuntimeError("UNAVAILABLE", this.lastError, this.config.providerId, error));
    });
    try {
      const hello = await this.request("provider.hello", {
        protocol: MODEL_PROVIDER_PROTOCOL_VERSION,
        providerId: this.config.providerId
      }, this.config.probeTimeoutMs ?? nodeHandshakeBudget(10_000));
      const value = hello as { protocol?: number; ok?: boolean };
      if (!value || value.protocol !== MODEL_PROVIDER_PROTOCOL_VERSION || value.ok !== true) {
        throw new ProviderRuntimeError("PROTOCOL_MISMATCH", "Provider 握手协议不兼容", this.config.providerId);
      }
      markNodeReady();
      this._healthy = true;
      if (this.config.providerConfig !== undefined) await this.configure(this.config.providerConfig);
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  public async configure(config: unknown): Promise<void> {
    const endpoint = bindUpstream((config ?? {}) as ProviderEndpointConfig, this.config.upstream);
    await this.request("provider.configure", endpoint.publicConfig, this.config.requestTimeoutMs ?? 10_000);
    this.upstream = endpoint.send;
  }

  public async listModels(): Promise<ProviderModel[]> {
    const result = await this.request("models.list", {}, this.config.requestTimeoutMs ?? 15_000);
    const parsed = zModels.parse(result);
    return parsed.models;
  }

  public async probe(): Promise<ProviderProbeResult> {
    const started = this.config.now?.() ?? Date.now();
    try {
      const result = await this.request("provider.probe", {}, this.config.probeTimeoutMs ?? 15_000);
      const parsed = ProviderProbeResultSchema.parse(result);
      return { ...parsed, latencyMs: (this.config.now?.() ?? Date.now()) - started };
    } catch (error) {
      const runtime = asProviderError(error, this.config.providerId, this.secrets);
      return {
        ok: false,
        latencyMs: (this.config.now?.() ?? Date.now()) - started,
        message: runtime.message
      };
    }
  }

  /** 单次生成/流式调用；requestId 同时用作 cancel 关联 ID。 */
  public async generate(params: Omit<ProviderGenerateParams, "requestId"> & { requestId?: string }, options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    onEvent?: (event: ProviderStreamEvent) => void;
    secrets?: string[];
  } = {}): Promise<{ requestId: string; events: ProviderStreamEvent[]; usage?: ProviderUsage }> {
    if (!this.healthy) throw new ProviderRuntimeError("UNAVAILABLE", "Provider 未运行或不健康", this.config.providerId);
    const requestId = params.requestId ?? randomUUID();
    const input = ProviderGenerateParamsSchema.parse({ ...params, requestId });
    for (const secret of options.secrets ?? []) this.addSecret(secret);
    const events: ProviderStreamEvent[] = [];
    let usage: ProviderUsage | undefined;
    const signal = options.signal;
    if (signal?.aborted) throw new ProviderRuntimeError("CANCELLED", "调用已取消", this.config.providerId);
    const onAbort = () => {
      void this.cancel(requestId).catch(() => undefined);
      this.rejectPending(requestId, new ProviderRuntimeError("CANCELLED", "调用已取消", this.config.providerId));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await this.request("generate.stream", input, options.timeoutMs ?? 120_000, (raw) => {
        const parsed = ProviderStreamEventSchema.parse(raw);
        if (parsed.type === "usage" || parsed.type === "finish") {
          if (parsed.type === "usage") usage = parsed.usage;
          else if (parsed.usage) usage = parsed.usage;
        }
        events.push(parsed);
        options.onEvent?.(parsed);
      }, requestId);
      const final = result as { usage?: ProviderUsage } | undefined;
      if (final?.usage) usage = final.usage;
      return { requestId, events, usage };
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  public async cancel(requestId: string): Promise<void> {
    if (!this.child || this.child.exitCode !== null) return;
    await this.request("generate.cancel", { requestId }, 2_000).catch(() => undefined);
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    for (const request of this.pending.values()) request.stream?.abort();
    const child = this.child;
    if (!child || child.exitCode !== null) {
      this._healthy = false;
      return;
    }
    try {
      await this.request("provider.shutdown", {}, 1_000);
    } catch {
      // 无响应则强制终止。
    }
    if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.race([
      this.exitPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 1_500))
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
    this.rejectAll(new ProviderRuntimeError("UNAVAILABLE", "Provider 已停止", this.config.providerId));
    this.child = undefined;
    this._healthy = false;
  }

  private request(
    method: string,
    params: unknown,
    timeoutMs: number,
    onEvent?: (event: unknown) => void,
    requestId?: string
  ): Promise<unknown> {
    if (!this.child || this.child.exitCode !== null || !this.child.stdin.writable) {
      return Promise.reject(new ProviderRuntimeError("UNAVAILABLE", "Provider 进程未运行", this.config.providerId));
    }
    const id = `host-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.get(id)?.stream?.abort();
        this.pending.delete(id);
        if (requestId) void this.cancel(requestId);
        reject(new ProviderRuntimeError("TIMEOUT", `Provider 调用超时: ${method}`, this.config.providerId));
      }, timeoutMs) : undefined;
      const pending: PendingRequest = {
        input: params,
        resolve: (value) => { pending.stream?.abort(); if (timer) clearTimeout(timer); resolve(value); },
        reject: (error) => { pending.stream?.abort(); if (timer) clearTimeout(timer); reject(error); },
        timer,
        onEvent,
        method,
        secrets: this.secrets,
        correlationId: requestId
      };
      this.pending.set(id, pending);
      this.write({ protocol: MODEL_PROVIDER_PROTOCOL_VERSION, id, method, params });
    });
  }

  private write(frame: Record<string, unknown>): void {
    if (!this.child?.stdin.writable) return;
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    const max = this.config.maxBufferBytes ?? 8 * 1024 * 1024;
    if (this.buffer.length > max) {
      this.buffer = "";
      this.lastError = "Provider IPC 输出超过大小限制";
      this.rejectAll(new ProviderRuntimeError("PROTOCOL_MISMATCH", this.lastError, this.config.providerId));
      void this.stop();
      return;
    }
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) {
        try {
          this.onMessage(JSON.parse(line) as IpcFrame);
        } catch (error) {
          const runtimeError = error instanceof ProviderRuntimeError
            ? error
            : new ProviderRuntimeError("PROTOCOL_MISMATCH", "Provider 发送了非法 IPC 帧", this.config.providerId);
          this.lastError = runtimeError.message;
          this._healthy = false;
          this.rejectAll(runtimeError);
          void this.stop();
        }
      }
      newline = this.buffer.indexOf("\n");
    }
  }

  private onMessage(message: IpcFrame): void {
    if (message.protocol !== MODEL_PROVIDER_PROTOCOL_VERSION) {
      throw new ProviderRuntimeError("PROTOCOL_MISMATCH", "Provider IPC 协议版本不匹配", this.config.providerId);
    }
    if (message.id !== undefined && message.method === undefined) {
      const pending = this.pending.get(String(message.id));
      if (!pending) return;
      if (message.event !== undefined && message.event !== null) {
        try {
          const event = ProviderStreamEventSchema.parse(message.event);
          pending.onEvent?.(event);
        } catch (error) {
          pending.reject(asProviderError(error, this.config.providerId, pending.secrets));
          this.pending.delete(String(message.id));
        }
        return;
      }
      this.pending.delete(String(message.id));
      if (message.error) {
        if (pending.correlationId && pending.method === "generate.stream" && /cancel/i.test(message.error.code ?? "")) {
          pending.reject(new ProviderRuntimeError("CANCELLED", "调用已取消", this.config.providerId));
          return;
        }
        const normalized = normalizeProviderError(
          ProviderErrorCodeSchema.options.find((code) => code === message.error?.code),
          message.error.message ?? "Provider 调用失败",
          pending.secrets
        );
        const delay = (message.error.data as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
        const retryAfterMs = typeof delay === "number" && Number.isFinite(delay) && delay >= 0 ? delay : undefined;
        pending.reject(new ProviderRuntimeError(normalized.code, normalized.message, this.config.providerId, undefined, retryAfterMs));
      } else pending.resolve(message.result);
      return;
    }
    if (message.method === "provider.upstream" && typeof message.id === "string" && message.id.startsWith("stream-")) {
      const parentId = (message.params as { parentId?: unknown })?.parentId;
      const parent = typeof parentId === "string" ? this.pending.get(parentId) : undefined;
      if (!this.stopping && this.upstream && parent && !parent.stream) {
        void this.forwardStream(message.id, parent, this.upstream);
        return;
      }
    }
    // Provider → Daemon 的主动请求默认拒绝；当前协议不开放文件、会话或模型代理能力。
    if (message.method !== undefined && message.id !== undefined) {
      this.write({
        protocol: MODEL_PROVIDER_PROTOCOL_VERSION,
        id: message.id,
        error: { code: "UNAUTHORIZED", message: "UNAUTHORIZED: Provider 不能调用 Daemon 能力" }
      });
    }
  }

  private async forwardStream(id: string, parent: PendingRequest, send: NonNullable<typeof this.upstream>) {
    const controller = parent.stream = new AbortController();
    const child = this.child;
    const write = (frame: Record<string, unknown>) => {
      if (child === this.child && child?.stdin.writable) this.write({ protocol: MODEL_PROVIDER_PROTOCOL_VERSION, id, ...frame });
    };
    try {
      const response = await send(parent.method, parent.input, controller.signal);
      write({ event: { status: response.status, retryAfter: response.headers.get("retry-after") } });
      let total = 0;
      const reader = response.body?.getReader();
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > 16 * 1024 * 1024 || this.config.upstream?.current?.() === false) throw new Error();
        for (let i = 0; i < value.length; i += 49152) {
          write({ event: { data: Buffer.from(value.subarray(i, i + 49152)).toString("base64") } });
        }
      }
      write({ result: true });
    } catch {
      controller.abort();
      write({ error: { code: "UNAVAILABLE", message: "受控 Provider 请求取消或失败" } });
    }
  }

  private rejectPending(requestId: string, error: ProviderRuntimeError): void {
    for (const [id, pending] of this.pending) {
      if (pending.method === "generate.stream" && pending.correlationId === requestId) {
        this.pending.delete(id);
        pending.reject(error);
      }
    }
  }

  private rejectAll(error: ProviderRuntimeError): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(error);
    }
  }
}

const zModels = z.object({ models: z.array(ProviderModelSchema).max(10_000) });

export function asProviderError(error: unknown, providerId?: string, secrets: string[] = []): ProviderRuntimeError {
  if (error instanceof ProviderRuntimeError) return error;
  const candidate = error as { code?: unknown; message?: unknown } | undefined;
  const code = typeof candidate?.code === "string" && ProviderErrorCodeSchema.options.includes(candidate.code as ProviderErrorCode)
    ? candidate.code as ProviderErrorCode
    : "INTERNAL_ERROR";
  const normalized = normalizeProviderError(code, String(candidate?.message ?? error), secrets);
  return new ProviderRuntimeError(normalized.code, normalized.message, providerId, error);
}
