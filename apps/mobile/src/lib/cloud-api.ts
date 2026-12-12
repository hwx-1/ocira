import Constants from "expo-constants";
import { fetch as streamingFetch } from "expo/fetch";
import { createUtf8StreamDecoder } from "./bytes";
import { createSseParser } from "./sse";
import { prefs, secure } from "./storage";
import {
  CLOUD_ERRORS,
  type ChatBillingOverview,
  type ChatMemoryItem,
  type CloudConversationPage,
  type CloudConversationSummary,
  type CloudMessagePage,
  type CloudModel,
  type CloudSession,
  type CloudTaskDetail,
  type CloudTaskEventPage,
  type CloudTaskPage,
  type CloudUser
} from "./types";

/**
 * 云网关客户端：账号 REST（/v1/auth/*）+ OpenAI 兼容云网关（/v1/ai/*）。
 * 双 Token 会话：accessToken 临期（<60s）自动静默续期，refreshToken 旋转式。
 */

const SESSION_KEY = "myagent.cloud-session";
const SERVER_URL_PREF = "server-url";

/** 与桌面端默认的云端网关保持一致；本地联调可用 EXPO_PUBLIC_CLOUD_API_URL 覆盖 */
export const DEFAULT_SERVER_URL =
  normalizeServerUrl(process.env.EXPO_PUBLIC_CLOUD_API_URL ?? "") ?? "https://relay.hwxzi.top";

function unreachableError(baseUrl: string): RpcError {
  return new RpcError(-32603, `无法连接服务器 ${baseUrl}，请检查网络后重试。`);
}

export class RpcError extends Error {
  public readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

export type OAuthProvider = "github" | "google";

export interface OAuthPollResult {
  status: "pending" | "success" | "expired";
  session?: CloudSession;
}

export function normalizeServerUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) return null;
  return trimmed;
}

function deviceName(): string {
  const name = Constants.deviceName;
  return typeof name === "string" && name.trim() ? name.trim().slice(0, 64) : "iPhone";
}

function safeJson(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function historyQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

function errorFrom(status: number, json: Record<string, unknown> | null): RpcError {
  const error = json?.error as { code?: unknown; message?: unknown } | undefined;
  const code = typeof error?.code === "number" ? error.code : -32603;
  const message = typeof error?.message === "string" ? error.message : `请求失败（HTTP ${status}）`;
  return new RpcError(code, message);
}

interface RequestOptions {
  body?: unknown;
  bearer?: string;
  signal?: AbortSignal;
}

export class CloudApi {
  private baseUrl = DEFAULT_SERVER_URL;
  private session: CloudSession | null = null;
  private refreshing: Promise<CloudSession> | null = null;
  private readonly listeners = new Set<(session: CloudSession | null) => void>();

  /** 启动时读回服务器地址与已登录会话 */
  public async hydrate(): Promise<void> {
    const saved = await prefs.get<string>(SERVER_URL_PREF, DEFAULT_SERVER_URL);
    this.baseUrl = normalizeServerUrl(saved) ?? DEFAULT_SERVER_URL;
    const raw = await secure.get(SESSION_KEY);
    if (raw) {
      const parsed = safeJson(raw) as CloudSession | null;
      this.session = parsed && typeof parsed.accessToken === "string" ? parsed : null;
    }
  }

  public getServerUrl(): string {
    return this.baseUrl;
  }

  public async setServerUrl(raw: string): Promise<boolean> {
    const normalized = normalizeServerUrl(raw);
    if (!normalized) return false;
    this.baseUrl = normalized;
    await prefs.set(SERVER_URL_PREF, normalized);
    return true;
  }

  public getSession(): CloudSession | null {
    return this.session;
  }

  public onSessionChange(listener: (session: CloudSession | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---------- 账号 ----------

  /** 邮箱验证码免密登录：发送 6 位验证码（60s 限频） */
  public async sendLoginCode(email: string): Promise<void> {
    await this.rawRequest("POST", "/v1/auth/email-code/send", { body: { email: email.trim().toLowerCase() } });
  }

  /** 核验验证码即登录；未注册邮箱自动建号 */
  public async loginWithEmailCode(email: string, code: string): Promise<CloudSession> {
    const session = await this.rawRequest<CloudSession>("POST", "/v1/auth/email-code/login", {
      body: { email: email.trim().toLowerCase(), code: code.trim(), deviceName: deviceName() }
    });
    await this.persist(session);
    return session;
  }

  public async me(): Promise<CloudUser> {
    return await this.authedRequest<CloudUser>("GET", "/v1/auth/me");
  }

  /** 更新昵称并同步内存/安全存储中的 session，所有页面立即生效。 */
  public async updateDisplayName(displayName: string): Promise<CloudUser> {
    const user = await this.authedRequest<CloudUser>("PATCH", "/v1/auth/me", {
      body: { displayName }
    });
    if (this.session) await this.persist({ ...this.session, user });
    return user;
  }

  public async logout(): Promise<void> {
    const refreshToken = this.session?.refreshToken;
    if (refreshToken) {
      try {
        await this.rawRequest("POST", "/v1/auth/logout", { body: { refreshToken } });
      } catch {
        // 登出失败不阻塞本机清会话
      }
    }
    await this.persist(null);
  }

  // ---------- 第三方授权（Codex 式浏览器授权 + 轮询取会话） ----------

  /** 云端可用的第三方登录方式 */
  public async oauthProviders(): Promise<Array<{ id: OAuthProvider; configured: boolean }>> {
    const json = await this.rawRequest<{ providers?: Array<{ id?: string; configured?: boolean }> }>(
      "GET",
      "/v1/auth/oauth/providers"
    );
    return (json.providers ?? [])
      .filter((item) => item.id === "github" || item.id === "google")
      .map((item) => ({ id: item.id as OAuthProvider, configured: item.configured !== false }));
  }

  public async startOAuth(provider: OAuthProvider): Promise<{ flowId: string; authUrl: string }> {
    return await this.rawRequest("POST", "/v1/auth/oauth/desktop-start", { body: { provider } });
  }

  /** 轮询授权结果；成功后立刻落盘会话 */
  public async pollOAuth(flowId: string): Promise<OAuthPollResult> {
    const json = await this.rawRequest<OAuthPollResult>(
      "GET",
      `/v1/auth/oauth/desktop-poll?flow_id=${encodeURIComponent(flowId)}`
    );
    if (json.status === "success" && json.session) await this.persist(json.session);
    return json;
  }

  public async cancelOAuth(flowId: string): Promise<void> {
    try {
      await this.rawRequest("POST", "/v1/auth/oauth/desktop-cancel", { body: { flowId } });
    } catch {
      // 取消失败不影响本地流程
    }
  }

  // ---------- 云网关 ----------

  /** 模型目录：GET /v1/ai/models */
  public async fetchModels(): Promise<CloudModel[]> {
    const json = await this.authedRequest<{
      data?: Array<{
        id?: string;
        display_name?: string;
        available?: boolean;
        capabilities?: string[];
        pricing?: { input_per_1k?: number; output_per_1k?: number };
      }>;
    }>("GET", "/v1/ai/models");
    return (json.data ?? [])
      .filter((item): item is { id: string } & typeof item => typeof item.id === "string" && item.id.length > 0)
      .map((item) => ({
        id: item.id,
        displayName: item.display_name && item.display_name.length > 0 ? item.display_name : item.id,
        inputPer1k: item.pricing?.input_per_1k ?? 0,
        outputPer1k: item.pricing?.output_per_1k ?? 0,
        available: item.available !== false,
        capabilities: item.capabilities ?? []
      }));
  }

  /**
   * 流式对话：POST /v1/ai/chat/completions（SSE 透传，data 行内含 delta.content）。
   * 落库模式：只发本轮用户消息，历史、记忆注入与消息落库都由网关负责。
   * 返回本次使用的会话 id（新建会话时由响应头带回）。
   */
  public async streamChat(params: {
    model: string;
    conversationId?: string | null;
    message: string;
    /** 本地稳定消息 id：重试复用，服务端据此避免重复落库。 */
    clientMessageId?: string | null;
    signal?: AbortSignal;
    onDelta: (text: string) => void;
  }): Promise<{ conversationId: string | null }> {
    const token = await this.validAccessToken();
    let response: Response;
    try {
      response = await streamingFetch(`${this.baseUrl}/v1/ai/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          model: params.model,
          messages: [{ role: "user", content: params.message }],
          stream: true,
          persist: true,
          ...(params.conversationId ? { conversationId: params.conversationId } : {}),
          ...(params.clientMessageId ? { clientMessageId: params.clientMessageId } : {})
        }),
        signal: params.signal
      });
    } catch (err) {
      if (params.signal?.aborted) throw err;
      throw unreachableError(this.baseUrl);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw errorFrom(response.status, safeJson(text));
    }
    const conversationId = response.headers.get("x-conversation-id");
    const body = response.body;
    if (!body) throw new RpcError(-32603, "响应没有事件流");

    const reader = body.getReader();
    const decode = createUtf8StreamDecoder();
    let failure: RpcError | null = null;
    const parser = createSseParser((payload) => {
      const json = safeJson(payload);
      if (!json) return;
      const error = json.error as { code?: unknown; message?: unknown } | undefined;
      if (typeof error?.message === "string") {
        failure = new RpcError(typeof error.code === "number" ? error.code : -32603, error.message);
        return;
      }
      const choices = json.choices as Array<{ delta?: { content?: unknown } }> | undefined;
      const content = choices?.[0]?.delta?.content;
      if (typeof content === "string" && content.length > 0) params.onDelta(content);
    });

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) parser.feed(decode(value));
        if (failure) break;
      }
      parser.flush();
    } finally {
      try {
        await reader.cancel();
      } catch {
        // 流已结束或已中断时忽略
      }
    }
    if (failure) throw failure;
    return { conversationId };
  }

  // ---------- 云端会话历史（桌面上行 + 云端对话） ----------

  public async fetchConversationPage(options: {
    limit?: number;
    archived?: boolean;
    cursor?: string | null;
  } = {}): Promise<CloudConversationPage> {
    const result = await this.authedRequest<Partial<CloudConversationPage>>(
      "GET",
      `/v1/history/conversations${historyQuery({
        limit: options.limit ?? 50,
        archived: options.archived === true,
        cursor: options.cursor
      })}`
    );
    return {
      conversations: result.conversations ?? [],
      hasMore: result.hasMore === true,
      nextCursor: result.nextCursor ?? null
    };
  }

  /** @deprecated 兼容旧调用；新代码请使用 fetchConversationPage 以支持归档与翻页。 */
  public async fetchConversations(): Promise<CloudConversationSummary[]> {
    return (await this.fetchConversationPage()).conversations;
  }

  public async fetchMessagePage(
    conversationId: string,
    options: { limit?: number; before?: string | null } = {}
  ): Promise<CloudMessagePage> {
    const result = await this.authedRequest<Partial<CloudMessagePage>>(
      "GET",
      `/v1/history/conversations/${encodeURIComponent(conversationId)}/messages${historyQuery({
        limit: options.limit ?? 100,
        before: options.before
      })}`
    );
    return {
      conversationId: result.conversationId,
      messages: result.messages ?? [],
      hasMore: result.hasMore === true,
      nextCursor: result.nextCursor ?? null
    };
  }

  /** @deprecated 仅返回最近一页；长会话请使用 fetchMessagePage 的 before 游标。 */
  public async fetchConversationMessages(conversationId: string) {
    return (await this.fetchMessagePage(conversationId)).messages;
  }

  public async updateConversation(
    conversationId: string,
    patch: { title?: string; archived?: boolean }
  ): Promise<void> {
    await this.authedRequest("PATCH", `/v1/history/conversations/${encodeURIComponent(conversationId)}`, {
      body: patch
    });
  }

  public async renameConversation(conversationId: string, title: string): Promise<void> {
    await this.updateConversation(conversationId, { title });
  }

  public async setConversationArchived(conversationId: string, archived: boolean): Promise<void> {
    await this.updateConversation(conversationId, { archived });
  }

  public async deleteConversation(conversationId: string): Promise<void> {
    await this.authedRequest("DELETE", `/v1/history/conversations/${encodeURIComponent(conversationId)}`);
  }

  // ---------- 云端任务历史（只读；实时控制仍走 RemoteEngineClient） ----------

  public async fetchCloudTasks(options: {
    limit?: number;
    deviceId?: string;
    archived?: boolean;
    cursor?: string | null;
  } = {}): Promise<CloudTaskPage> {
    const result = await this.authedRequest<Partial<CloudTaskPage>>(
      "GET",
      `/v1/history/tasks${historyQuery({
        limit: options.limit ?? 50,
        deviceId: options.deviceId,
        archived: options.archived === true,
        cursor: options.cursor
      })}`
    );
    return {
      tasks: result.tasks ?? [],
      hasMore: result.hasMore === true,
      nextCursor: result.nextCursor ?? null
    };
  }

  public async fetchCloudTask(deviceId: string, taskId: string): Promise<CloudTaskDetail> {
    return await this.authedRequest<CloudTaskDetail>(
      "GET",
      `/v1/history/tasks/${encodeURIComponent(deviceId)}/${encodeURIComponent(taskId)}`
    );
  }

  public async fetchCloudTaskEvents(
    deviceId: string,
    taskId: string,
    options: { limit?: number; beforeSeq?: number | null } = {}
  ): Promise<CloudTaskEventPage> {
    const result = await this.authedRequest<Partial<CloudTaskEventPage>>(
      "GET",
      `/v1/history/tasks/${encodeURIComponent(deviceId)}/${encodeURIComponent(taskId)}/events${historyQuery({
        limit: options.limit ?? 200,
        beforeSeq: options.beforeSeq
      })}`
    );
    return {
      events: result.events ?? [],
      hasMore: result.hasMore === true,
      nextBeforeSeq: result.nextBeforeSeq ?? null,
      lastSeq: result.lastSeq ?? null
    };
  }

  /** 附件相对路径补全当前云网关；OSS/CDN 绝对签名 URL 原样返回。 */
  public resolveHistoryAssetUrl(url: string): string {
    if (/^https?:\/\//i.test(url)) return url;
    if (url.startsWith("//")) return `https:${url}`;
    return `${this.baseUrl}${url.startsWith("/") ? "" : "/"}${url}`;
  }

  public async fetchMemories(): Promise<{ memories: ChatMemoryItem[]; memoryEnabled: boolean }> {
    const json = await this.authedRequest<{ memories?: ChatMemoryItem[]; memoryEnabled?: boolean }>(
      "GET",
      "/v1/chat/memories"
    );
    return { memories: json.memories ?? [], memoryEnabled: json.memoryEnabled !== false };
  }

  public async deleteMemory(memoryId: string): Promise<void> {
    await this.authedRequest("DELETE", `/v1/chat/memories/${encodeURIComponent(memoryId)}`);
  }

  /** 清空全部记忆条目（保留对话历史） */
  public async clearMemories(): Promise<void> {
    await this.authedRequest("DELETE", "/v1/chat/memories");
  }

  public async setMemoryEnabled(enabled: boolean): Promise<boolean> {
    const json = await this.authedRequest<{ memoryEnabled?: boolean }>("PUT", "/v1/chat/prefs", {
      body: { memoryEnabled: enabled }
    });
    return json.memoryEnabled !== false;
  }

  /** 清空该账号在云端的全部会话与记忆 */
  public async clearChatData(): Promise<void> {
    await this.authedRequest("DELETE", "/v1/chat/data");
  }

  public async fetchBillingOverview(): Promise<ChatBillingOverview> {
    return await this.authedRequest<ChatBillingOverview>("GET", "/v1/billing/overview");
  }

  // ---------- Token 管理 ----------

  /** 取有效 accessToken；临期自动刷新（单飞：并发调用共享同一次刷新） */
  public async validAccessToken(): Promise<string> {
    const current = this.session;
    if (!current) throw new RpcError(CLOUD_ERRORS.UNAUTHORIZED, "未登录");
    if (current.accessExpiresAt - Date.now() > 60_000) return current.accessToken;
    return (await this.refresh()).accessToken;
  }

  private async refresh(force = false): Promise<CloudSession> {
    if (this.refreshing) return await this.refreshing;
    const current = this.session;
    if (!current) throw new RpcError(CLOUD_ERRORS.UNAUTHORIZED, "未登录");
    if (!force && current.accessExpiresAt - Date.now() > 60_000) return current;

    const task = (async () => {
      const fresh = await this.rawRequest<CloudSession>("POST", "/v1/auth/refresh", {
        body: { refreshToken: current.refreshToken }
      });
      await this.persist(fresh);
      return fresh;
    })();
    this.refreshing = task;
    try {
      return await task;
    } catch (err) {
      // refreshToken 已失效（旋转作废 / 全端下线）：清会话回登录页
      if (
        err instanceof RpcError &&
        (err.code === CLOUD_ERRORS.INVALID_REFRESH_TOKEN || err.code === CLOUD_ERRORS.UNAUTHORIZED)
      ) {
        await this.persist(null);
      }
      throw err;
    } finally {
      this.refreshing = null;
    }
  }

  private async persist(session: CloudSession | null): Promise<void> {
    this.session = session;
    if (session) await secure.set(SESSION_KEY, JSON.stringify(session));
    else await secure.remove(SESSION_KEY);
    for (const listener of this.listeners) listener(session);
  }

  // ---------- HTTP 基建 ----------

  private async rawRequest<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (options.bearer) headers.Authorization = `Bearer ${options.bearer}`;
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: options.signal
      });
    } catch (err) {
      if (options.signal?.aborted) throw err;
      throw unreachableError(this.baseUrl);
    }
    const text = await response.text();
    const json = text ? safeJson(text) : null;
    if (!response.ok) throw errorFrom(response.status, json);
    return (json ?? {}) as T;
  }

  /** 带 Bearer 的请求：401 时静默刷新后重试一次 */
  private async authedRequest<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const token = await this.validAccessToken();
    try {
      return await this.rawRequest<T>(method, path, { ...options, bearer: token });
    } catch (err) {
      if (err instanceof RpcError && err.code === CLOUD_ERRORS.UNAUTHORIZED) {
        const fresh = await this.refresh(true);
        return await this.rawRequest<T>(method, path, { ...options, bearer: fresh.accessToken });
      }
      throw err;
    }
  }
}
