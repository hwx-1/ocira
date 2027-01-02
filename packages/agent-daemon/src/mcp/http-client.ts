import { hostFetch } from "../system/host-http.js";
import { authorizeMcpOAuth, refreshMcpOAuthToken } from "./oauth.js";
import { isValidSafeHttpHeaderName, resolveMcpHttpAuth } from "./oauth-store.js";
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
import type {
  McpClient,
  McpPromptDefinition,
  McpPromptGetResult,
  McpResourceDefinition,
  McpResourceReadResult,
  McpResourceTemplateDefinition,
  McpServerCapabilities,
  McpServerConfig,
  McpToolResult
} from "./types.js";

export function mcpEndpoint(raw: string) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash ||
      [...url.searchParams.keys()].some(key => /token|key|secret|auth|password|signature/i.test(key))) {
    throw new Error("MCP 仅接受无内嵌凭据的 HTTP(S) 地址");
  }
  return url;
}

type Answer = (reply: ReturnType<typeof answerMcpRequest>) => Promise<void>;

class McpUnauthorizedError extends Error {
  constructor(
    message: string,
    readonly wwwAuthenticate: string | null
  ) {
    super(message);
  }
}

class McpFallbackToSseError extends Error {
  constructor(readonly status: number) {
    super(`Streamable HTTP POST returned ${status}`);
  }
}

class McpSessionExpiredError extends Error {
  constructor() {
    super("MCP 会话已失效，请重新连接并确认调用");
  }
}

async function parseReply(
  data: string,
  id: number,
  answer: Answer,
  onNotification?: (method: string) => void
) {
  let message;
  try { message = JSON.parse(data); } catch { throw new Error("MCP HTTP 响应不是有效 JSON"); }
  const reply = parseMcpMessage(message);
  if (reply.kind === "notification") {
    onNotification?.(reply.method);
    return;
  }
  if (reply.kind === "request") {
    await answer(answerMcpRequest(reply));
    return;
  }
  if (reply.kind !== "reply" || reply.id !== id) return;
  if (reply.error) throw new Error("MCP 服务返回 RPC 错误");
  return reply.result;
}

/** A Streamable HTTP POST can have notifications before its response and
 * need not close the stream after that response. Never wait for EOF on SSE. */
async function readReply(
  response: Response,
  id: number,
  answer: Answer,
  onNotification?: (method: string) => void
) {
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const sse = type === "text/event-stream";
  if (!response.body || (!sse && type !== "application/json")) throw new Error("需要 Streamable HTTP MCP 端点");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      size += value?.length ?? 0;
      if (size > 8 * 1024 * 1024) throw new Error("MCP HTTP 响应超出大小限制");
      buffer += decoder.decode(value, { stream: !done });
      if (sse) {
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop()!;
        for (const frame of frames) {
          const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).trimStart()).join("\n");
          if (!data) continue;
          const reply = await parseReply(data, id, answer, onNotification);
          if (reply) return reply;
        }
      }
      if (done) break;
    }
    const result = !sse && await parseReply(buffer, id, answer, onNotification);
    if (!result) throw new Error("未收到对应的 MCP HTTP 响应");
    return result;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

interface SsePending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Dual-mode HTTP MCP client:
 * 1. Streamable HTTP (2025-11-25 / 2025-06-18 / 2025-03-26) by default.
 * 2. Automatic fallback to Legacy HTTP+SSE (2024-11-05+) when the server rejects
 *    Streamable HTTP POST with 405/404/400/406 or serves an SSE stream directly.
 * 3. Unified 0600 auth vault (OAuth 2.1 CIMD/DCR + multi-account + Bearer + safe custom headers + bearerTokenEnvVar).
 */
export class McpHttpClient implements McpClient {
  private readonly url: URL;
  private readonly lifetime = new AbortController();
  private sessionId?: string;
  private version?: string;
  private serverCaps: McpServerCapabilities = {};
  private authorization?: string;
  private customHeaders: Record<string, string> = {};
  private nextId = 1;
  /** Non-null when connected via Legacy HTTP+SSE fallback. */
  private ssePostUrl?: URL;
  private ssePending = new Map<number, SsePending>();
  private sseAlive = false;
  private exited = false;
  public onToolsChanged?: () => void;

  constructor(
    private readonly config: McpServerConfig,
    private readonly onExit?: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void
  ) {
    this.url = mcpEndpoint(config.url!);
  }

  private notifyUnexpectedExit(reason: string) {
    if (this.exited || this.lifetime.signal.aborted) return;
    this.exited = true;
    this.onExit?.(null, null, reason);
  }

  private mergeCustomHeaders(vaultHeaders: Record<string, string>) {
    const merged: Record<string, string> = { ...vaultHeaders };
    if (this.config.headers) {
      for (const [key, value] of Object.entries(this.config.headers)) {
        if (key.toLowerCase() === "authorization") {
          if (!this.authorization && typeof value === "string" && !/[\0\r\n]/.test(value)) {
            this.authorization = value.trim();
          }
          continue;
        }
        if (isValidSafeHttpHeaderName(key) && typeof value === "string" && !/[\0\r\n]/.test(value)) {
          merged[key] = value.trim();
        }
      }
    }
    this.customHeaders = merged;
  }

  private headers(accept = "application/json, text/event-stream") {
    return {
      ...this.customHeaders,
      "Content-Type": "application/json",
      Accept: accept,
      ...(this.authorization && { Authorization: this.authorization }),
      ...(this.sessionId && { "Mcp-Session-Id": this.sessionId }),
      ...(this.version && { "MCP-Protocol-Version": this.version })
    };
  }

  private async post(message: object, signal: AbortSignal, targetUrl = this.url, allowSseFallback = false) {
    signal.throwIfAborted();
    if (this.config.current?.() === false) throw new Error("MCP 服务授权已失效");
    const response = await hostFetch(targetUrl.href, {
      method: "POST", signal, headers: this.headers(), redirect: "error", credentials: "omit",
      body: JSON.stringify(message)
    });
    if (!response.ok) {
      const wwwAuthenticate = response.headers.get("www-authenticate");
      void response.body?.cancel().catch(() => {});
      if ([401, 403].includes(response.status)) {
        throw new McpUnauthorizedError(
          "MCP 需要授权，请点击「测试连接」完成浏览器 OAuth 登录或在安全凭证区配置访问令牌",
          wwwAuthenticate
        );
      }
      if (allowSseFallback && [400, 404, 405, 406].includes(response.status) && !this.sessionId) {
        throw new McpFallbackToSseError(response.status);
      }
      if (response.status === 404 && this.sessionId) {
        // Clear expired session ID. Discovery calls may re-initialize; tools/call never replays.
        this.sessionId = undefined;
        throw new McpSessionExpiredError();
      }
      throw new Error("MCP HTTP 请求失败 (" + response.status + ")");
    }
    return response;
  }

  private async sendStreamable(method: string, params: unknown, timeout: number, abort?: AbortSignal, allowSseFallback = false) {
    const id = method === "notifications/initialized" ? undefined : this.nextId++;
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeout), ...(abort ? [abort] : [])]);
    const response = await this.post({ jsonrpc: "2.0", id, method, params }, signal, this.url, allowSseFallback);
    if (id === undefined) {
      void response.body?.cancel().catch(() => {});
      return;
    }
    if (method === "initialize") {
      const session = response.headers.get("mcp-session-id");
      if (session !== null && !/^[!-~]{1,1024}$/.test(session)) {
        void response.body?.cancel().catch(() => {});
        throw new Error("无效的 MCP 会话标识");
      }
      this.sessionId = session ?? undefined;
    }
    let requests = 0;
    const result = await readReply(
      response,
      id,
      async reply => {
        if (++requests > 32) throw new Error("MCP 单次响应包含过多回调请求");
        const ack = await this.post(reply, signal);
        void ack.body?.cancel().catch(() => {});
      },
      (notifMethod) => {
        if (notifMethod === "notifications/tools/list_changed") {
          this.onToolsChanged?.();
        }
      }
    );
    signal.throwIfAborted();
    return result;
  }

  private rejectAllSse(error: Error) {
    for (const item of this.ssePending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.ssePending.clear();
  }

  private async openLegacySseStream(timeout: number): Promise<void> {
    const signal = this.lifetime.signal;
    const openTimeout = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    const response = await hostFetch(this.url.href, {
      method: "GET",
      headers: {
        ...this.customHeaders,
        Accept: "text/event-stream",
        ...(this.authorization && { Authorization: this.authorization })
      },
      redirect: "error",
      credentials: "omit",
      signal
    });
    if (!response.ok) {
      const wwwAuthenticate = response.headers.get("www-authenticate");
      void response.body?.cancel().catch(() => {});
      if ([401, 403].includes(response.status)) {
        throw new McpUnauthorizedError(
          "MCP 需要授权，请点击「测试连接」完成浏览器 OAuth 登录或在安全凭证区配置访问令牌",
          wwwAuthenticate
        );
      }
      throw new Error("MCP SSE 连接失败 (" + response.status + ")");
    }
    const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!response.body || contentType !== "text/event-stream") {
      void response.body?.cancel().catch(() => {});
      throw new Error("需要 Streamable HTTP 或 SSE MCP 端点");
    }

    let resolveEndpoint!: (u: URL) => void;
    let rejectEndpoint!: (e: Error) => void;
    const endpointReady = new Promise<URL>((resolve, reject) => {
      resolveEndpoint = resolve;
      rejectEndpoint = reject;
    });
    const onOpenAbort = () => rejectEndpoint(new Error("等待 MCP SSE 端点超时"));
    openTimeout.addEventListener("abort", onOpenAbort, { once: true });

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    this.sseAlive = true;

    const pump = async () => {
      let buffer = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop()!;
          for (const frame of frames) {
            let eventName = "message";
            const dataLines: string[] = [];
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
            }
            const data = dataLines.join("\n").trim();
            if (!data) continue;
            if (eventName === "endpoint" && !this.ssePostUrl) {
              try {
                const candidate = new URL(data, this.url);
                if (candidate.origin !== this.url.origin) {
                  throw new Error("MCP SSE 返回了跨源回调地址，已拒绝");
                }
                mcpEndpoint(candidate.href);
                this.ssePostUrl = candidate;
                resolveEndpoint(candidate);
              } catch (err) {
                rejectEndpoint(err instanceof Error ? err : new Error(String(err)));
                return;
              }
              continue;
            }
            if (eventName === "message") {
              let parsed: unknown;
              try { parsed = JSON.parse(data); } catch { continue; }
              let msg: ReturnType<typeof parseMcpMessage>;
              try { msg = parseMcpMessage(parsed); } catch { continue; }
              if (msg.kind === "notification") {
                if (msg.method === "notifications/tools/list_changed") {
                  this.onToolsChanged?.();
                }
                continue;
              }
              if (msg.kind === "request" && this.ssePostUrl) {
                const reply = answerMcpRequest(msg);
                void this.post(reply, this.lifetime.signal, this.ssePostUrl).then(r => r.body?.cancel()).catch(() => {});
                continue;
              }
              if (msg.kind === "reply" && typeof msg.id === "number") {
                const pending = this.ssePending.get(msg.id);
                if (!pending) continue;
                clearTimeout(pending.timer);
                this.ssePending.delete(msg.id);
                if (msg.error) pending.reject(new Error(msg.error));
                else pending.resolve(msg.result);
              }
            }
          }
        }
      } catch (err) {
        rejectEndpoint(err instanceof Error ? err : new Error(String(err)));
      } finally {
        const wasAlive = this.sseAlive;
        this.sseAlive = false;
        void reader.cancel().catch(() => {});
        this.rejectAllSse(new Error("MCP SSE 连接已关闭"));
        if (wasAlive && this.version) {
          this.notifyUnexpectedExit("MCP SSE 连接已断开");
        }
      }
    };
    void pump();

    try {
      await endpointReady;
    } finally {
      openTimeout.removeEventListener("abort", onOpenAbort);
    }
  }

  private async sendLegacySse(method: string, params: unknown, timeout: number, abort?: AbortSignal): Promise<unknown> {
    if (!this.ssePostUrl || !this.sseAlive) throw new Error("MCP SSE 连接未就绪");
    const id = method === "notifications/initialized" ? undefined : this.nextId++;
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeout), ...(abort ? [abort] : [])]);
    if (id === undefined) {
      const res = await this.post({ jsonrpc: "2.0", method, params }, signal, this.ssePostUrl);
      void res.body?.cancel().catch(() => {});
      return;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ssePending.delete(id);
        signal.removeEventListener("abort", onAbort);
        reject(new Error(`MCP SSE 请求超时: ${method}`));
      }, timeout);
      const onAbort = () => {
        clearTimeout(timer);
        this.ssePending.delete(id);
        reject(new Error("MCP 请求已取消"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.ssePending.set(id, {
        resolve: (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
        timer
      });
      void this.post({ jsonrpc: "2.0", id, method, params }, signal, this.ssePostUrl).then(
        (res) => { void res.body?.cancel().catch(() => {}); },
        (err) => {
          const pending = this.ssePending.get(id);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.ssePending.delete(id);
          signal.removeEventListener("abort", onAbort);
          pending.reject(err instanceof Error ? err : new Error(String(err)));
        }
      );
    });
  }

  private send(method: string, params: unknown, timeout: number, abort?: AbortSignal) {
    return this.ssePostUrl
      ? this.sendLegacySse(method, params, timeout, abort)
      : this.sendStreamable(method, params, timeout, abort);
  }

  /**
   * Execute an active-session RPC with safe automatic recovery:
   * - HTTP 401 Unauthorized (with useAuthStore): OAuth middleware rejected before executing the RPC;
   *   silently refresh the OAuth token once and retry.
   * - HTTP 404 expired Mcp-Session-Id:
   *   - Pure discovery RPCs (`allowSessionReinit: true`): transparently re-initialize session once.
   *   - Tool execution (`allowSessionReinit: false`): NEVER replay; evict session and fail closed.
   */
  private async sendWithRecovery(
    method: string,
    params: unknown,
    timeout: number,
    abort: AbortSignal | undefined,
    options: { allowSessionReinit: boolean }
  ): Promise<unknown> {
    try {
      return await this.send(method, params, timeout, abort);
    } catch (error) {
      if (error instanceof McpUnauthorizedError && this.config.useAuthStore) {
        const refreshed = await refreshMcpOAuthToken(this.url.href, this.lifetime.signal, this.config.accountId);
        if (refreshed) {
          this.authorization = `Bearer ${refreshed}`;
          return this.send(method, params, timeout, abort);
        }
        this.notifyUnexpectedExit(error.message);
        this.stop();
        throw error;
      }
      if (error instanceof McpSessionExpiredError) {
        if (options.allowSessionReinit && !this.ssePostUrl) {
          const handshakeTimeout = Math.min(timeout, 20_000);
          const initialized = await this.initializeWithFallback(handshakeTimeout);
          this.version = negotiateMcp(initialized.info, initialized.transport);
          this.serverCaps = extractServerCapabilities(initialized.info);
          await this.send("notifications/initialized", {}, handshakeTimeout);
          return this.send(method, params, timeout, abort);
        }
        this.notifyUnexpectedExit(error.message);
        this.stop();
        throw error;
      }
      throw error;
    }
  }

  private async initializeWithFallback(handshakeTimeout: number): Promise<{ info: unknown; transport: "http" | "sse" }> {
    try {
      const info = await this.sendStreamable("initialize", initializeMcp(), handshakeTimeout, undefined, true);
      return { info, transport: "http" };
    } catch (err) {
      if (!(err instanceof McpFallbackToSseError)) throw err;
      await this.openLegacySseStream(handshakeTimeout);
      const info = await this.sendLegacySse("initialize", initializeMcp(), handshakeTimeout);
      return { info, transport: "sse" };
    }
  }

  async start() {
    const handshakeTimeout = Math.min(this.config.timeoutMs ?? 20_000, 30_000);
    if (this.config.useAuthStore || this.config.bearerTokenEnvVar || this.config.headers) {
      const stored = this.config.useAuthStore || this.config.bearerTokenEnvVar
        ? resolveMcpHttpAuth(this.url.href, this.config.serverId, {
            accountId: this.config.accountId,
            bearerTokenEnvVar: this.config.bearerTokenEnvVar,
            pluginId: this.config.pluginId
          })
        : { oauthExpired: false, hasRefreshToken: false, headers: {} };
      if (stored.oauthExpired && stored.hasRefreshToken) {
        const refreshed = await refreshMcpOAuthToken(this.url.href, this.lifetime.signal, this.config.accountId);
        this.authorization = refreshed ? `Bearer ${refreshed}` : stored.authorization;
      } else {
        this.authorization = stored.authorization;
      }
      this.mergeCustomHeaders(stored.headers);
    }

    let initialized: { info: unknown; transport: "http" | "sse" };
    try {
      initialized = await this.initializeWithFallback(handshakeTimeout);
    } catch (error) {
      if (!(error instanceof McpUnauthorizedError) || !this.config.useAuthStore) throw error;
      // 1. Try silent refresh first if a refresh token is stored.
      const refreshed = await refreshMcpOAuthToken(this.url.href, this.lifetime.signal, this.config.accountId);
      if (refreshed) {
        this.authorization = `Bearer ${refreshed}`;
        try {
          initialized = await this.initializeWithFallback(handshakeTimeout);
        } catch (retryErr) {
          if (!(retryErr instanceof McpUnauthorizedError) || !this.config.openBrowser) throw retryErr;
          const token = await authorizeMcpOAuth({
            mcpUrl: this.url.href,
            serverName: this.config.name,
            wwwAuthenticate: retryErr.wwwAuthenticate ?? error.wwwAuthenticate,
            signal: this.lifetime.signal,
            openBrowser: this.config.openBrowser,
            timeoutMs: this.config.timeoutMs ?? 180_000
          });
          this.authorization = `Bearer ${token}`;
          initialized = await this.initializeWithFallback(handshakeTimeout);
        }
      } else if (this.config.openBrowser) {
        // 2. Interactive browser OAuth 2.1 (CIMD / DCR + PKCE + Loopback Callback)
        const token = await authorizeMcpOAuth({
          mcpUrl: this.url.href,
          serverName: this.config.name,
          wwwAuthenticate: error.wwwAuthenticate,
          signal: this.lifetime.signal,
          openBrowser: this.config.openBrowser,
          timeoutMs: this.config.timeoutMs ?? 180_000
        });
        this.authorization = `Bearer ${token}`;
        initialized = await this.initializeWithFallback(handshakeTimeout);
      } else {
        throw error;
      }
    }

    this.version = negotiateMcp(initialized.info, initialized.transport);
    this.serverCaps = extractServerCapabilities(initialized.info);
    await this.send("notifications/initialized", {}, handshakeTimeout);
  }

  capabilities(): McpServerCapabilities {
    return { ...this.serverCaps };
  }

  listTools() {
    const listTimeout = Math.min(this.config.timeoutMs ?? 20_000, 30_000);
    return listAllTools(
      (cursor, remaining) => this.sendWithRecovery("tools/list", { cursor }, remaining, undefined, { allowSessionReinit: true }),
      listTimeout
    );
  }

  listResources(): Promise<{ resources: McpResourceDefinition[] }> {
    if (!this.serverCaps.resources) return Promise.resolve({ resources: [] });
    const listTimeout = Math.min(this.config.timeoutMs ?? 20_000, 30_000);
    return listAllResources(
      (cursor, remaining) => this.sendWithRecovery("resources/list", cursor ? { cursor } : {}, remaining, undefined, { allowSessionReinit: true }),
      listTimeout
    );
  }

  listResourceTemplates(): Promise<{ resourceTemplates: McpResourceTemplateDefinition[] }> {
    if (!this.serverCaps.resources) return Promise.resolve({ resourceTemplates: [] });
    const listTimeout = Math.min(this.config.timeoutMs ?? 20_000, 30_000);
    return listAllResourceTemplates(
      (cursor, remaining) => this.sendWithRecovery("resources/templates/list", cursor ? { cursor } : {}, remaining, undefined, { allowSessionReinit: true }),
      listTimeout
    );
  }

  async readResource(uri: string, timeout = 30_000, signal?: AbortSignal): Promise<McpResourceReadResult> {
    if (!this.serverCaps.resources) throw new Error("该 MCP 服务未声明支持 Resources 能力");
    const result = await this.sendWithRecovery("resources/read", { uri }, timeout, signal, { allowSessionReinit: true });
    return parseMcpResourceReadResult(result);
  }

  listPrompts(): Promise<{ prompts: McpPromptDefinition[] }> {
    if (!this.serverCaps.prompts) return Promise.resolve({ prompts: [] });
    const listTimeout = Math.min(this.config.timeoutMs ?? 20_000, 30_000);
    return listAllPrompts(
      (cursor, remaining) => this.sendWithRecovery("prompts/list", cursor ? { cursor } : {}, remaining, undefined, { allowSessionReinit: true }),
      listTimeout
    );
  }

  async getPrompt(
    name: string,
    args: Record<string, string> | undefined,
    timeout = 30_000,
    signal?: AbortSignal
  ): Promise<McpPromptGetResult> {
    if (!this.serverCaps.prompts) throw new Error("该 MCP 服务未声明支持 Prompts 能力");
    const result = await this.sendWithRecovery(
      "prompts/get",
      args && Object.keys(args).length ? { name, arguments: args } : { name },
      timeout,
      signal,
      { allowSessionReinit: true }
    );
    return parseMcpPromptGetResult(result);
  }

  async callTool(name: string, args: unknown, timeout: number, signal?: AbortSignal): Promise<McpToolResult> {
    const result = await this.sendWithRecovery("tools/call", { name, arguments: args }, timeout, signal, { allowSessionReinit: false });
    return parseMcpToolResult(result);
  }

  isRunning() {
    return !!this.version && !this.lifetime.signal.aborted && (!this.ssePostUrl || this.sseAlive);
  }

  pid() { return undefined; }

  stop() {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.rejectAllSse(new Error("MCP HTTP 服务已停止"));
    if (this.sessionId && this.config.current?.() !== false) void hostFetch(this.url.href, {
      method: "DELETE", headers: this.headers(), redirect: "error", credentials: "omit", signal: AbortSignal.timeout(3000)
    }).then(res => res.body?.cancel()).catch(() => {});
  }
}
