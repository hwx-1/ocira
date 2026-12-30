import Constants from "expo-constants";
import { Platform } from "react-native";
import { normalizeGatewayUrl } from "./gateway-url";
import type { PairingProof } from "../remote/pairings";
import { mobileDeviceName } from "../remote/device-name";
import { fetch as streamingFetch } from "expo/fetch";
import { createUtf8StreamDecoder } from "../lib/bytes";
import { withLoginTimeout } from "../account/login-flow";
import { createSseParser, parseChatStreamPayload } from "./sse";
import { prefs, secure } from "../lib/storage";
import { CLOUD_ERRORS, type ChatBillingOverview, type ChatConversationSummary, type ChatHistoryMessage, type ChatMemoryItem, type ChatMemoryPreferences, type CloudConversationPage, type CloudMessagePage, type CloudModel, type CloudSession, type CloudTaskDetail, type CloudTaskEventPage, type CloudTaskPage, type CloudUser } from "../lib/types";

/**
 * 云网关客户端：账号 REST（/v1/auth/*）+ OpenAI 兼容云网关（/v1/ai/*）。
 * 双 Token 会话：accessToken 临期（<60s）自动静默续期，refreshToken 旋转式。
 */

const SESSION_KEY = "myagent.cloud-session";
const SERVER_URL_PREF = "server-url";
export const requireHttpsGateway = Constants.expoConfig?.extra?.enforceHttps === true ||
  (Platform.OS === "android" && typeof __DEV__ !== "undefined" && !__DEV__);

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
  return normalizeGatewayUrl(raw, requireHttpsGateway);
}

function safeJson(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function errorFrom(status: number, json: Record<string, unknown> | null, rawText?: string): RpcError {
  const rawError = json?.error;
  if (typeof rawError === "string" && rawError.trim()) {
    return new RpcError(-32603, rawError.trim());
  }
  const error = rawError && typeof rawError === "object" ? (rawError as { code?: unknown; message?: unknown }) : undefined;
  const code = typeof error?.code === "number" ? error.code : -32603;
  const message =
    typeof error?.message === "string" && error.message.trim()
      ? error.message.trim()
      : typeof json?.message === "string" && json.message.trim()
        ? json.message.trim()
        : rawText && rawText.trim() && !rawText.trim().startsWith("<")
          ? rawText.trim().slice(0, 160)
          : `请求失败（HTTP ${status}）`;
  return new RpcError(code, message);
}

/** 历史接口查询串：忽略空值，避免向服务端发送 `?cursor=` 之类的空参数。 */
function historyQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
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
    // 冷启动时钥匙串可能尚不可读。只重试读取异常，正常的空记录立即放行。
    const delays = Platform.OS === "ios" ? [150, 500] : [];
    for (const delay of delays) {
      try {
        await this.restoreSession();
        return;
      } catch {
        await new Promise<void>(resolve => setTimeout(resolve, delay));
      }
    }
    await this.restoreSession();
  }

  private async restoreSession(): Promise<void> {
    const options = { throwOnError: Platform.OS === "ios" };
    const saved = await prefs.get<string>(SERVER_URL_PREF, DEFAULT_SERVER_URL, options)
      .catch(error => {
        // 损坏的配置按无效网关处理，不能把自定义网关的凭据带到默认网关。
        if (error instanceof SyntaxError) return null;
        throw error;
      });
    const restored = typeof saved === "string" ? normalizeServerUrl(saved) : null;
    this.baseUrl = restored ?? DEFAULT_SERVER_URL;
    if (!restored) {
      // Sessions obtained on a now-invalid gateway cannot be sent to the default.
      await secure.remove(SESSION_KEY);
      return;
    }
    const raw = await secure.get(SESSION_KEY, options);
    if (raw) {
      const parsed = safeJson(raw) as CloudSession | null;
      if (parsed && typeof parsed.accessToken === "string" && parsed.accessToken
        && typeof parsed.refreshToken === "string" && parsed.refreshToken
        && Number.isFinite(parsed.accessExpiresAt) && Number.isFinite(parsed.refreshExpiresAt)
        && typeof parsed.user?.id === "string"
        && (typeof parsed.user.email === "string" || typeof parsed.user.phone === "string")) {
        this.session = {
          ...parsed,
          user: { ...parsed.user, email: typeof parsed.user.email === "string" ? parsed.user.email : "" }
        };
      } else {
        await secure.remove(SESSION_KEY);
      }
    }
  }

  public getServerUrl(): string {
    return this.baseUrl;
  }

  public async setServerUrl(raw: string): Promise<boolean> {
    const normalized = normalizeServerUrl(raw);
    if (!normalized) return false;
    if (normalized === this.baseUrl) return true;
    await this.logout();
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
    await withLoginTimeout((signal) =>
      this.rawRequest("POST", "/v1/auth/email-code/send", { signal, body: { email: email.trim().toLowerCase() } })
    );
  }

  /** 核验验证码即登录；未注册邮箱自动建号 */
  public async loginWithEmailCode(email: string, code: string): Promise<CloudSession> {
    const session = await withLoginTimeout((signal) =>
      this.rawRequest<CloudSession>("POST", "/v1/auth/email-code/login", {
        signal, body: { email: email.trim().toLowerCase(), code: code.trim(), deviceName: mobileDeviceName() }
      })
    );
    await this.persist(session);
    return session;
  }

  /** 手机号短信验证码免密登录：发送 6 位短信验证码（60s 限频） */
  public async sendPhoneCode(phone: string): Promise<void> {
    await withLoginTimeout((signal) =>
      this.rawRequest("POST", "/v1/auth/phone-code/send", { signal, body: { phone: phone.trim() } })
    );
  }

  /** 核验短信验证码即登录；未注册手机号自动建号 */
  public async loginWithPhoneCode(phone: string, code: string): Promise<CloudSession> {
    const session = await withLoginTimeout((signal) =>
      this.rawRequest<CloudSession>("POST", "/v1/auth/phone-code/login", {
        signal, body: { phone: phone.trim(), code: code.trim(), deviceName: mobileDeviceName() }
      })
    );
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
    // Stop new authenticated requests immediately, and use the previous gateway for revocation.
    const refreshToken = this.session?.refreshToken;
    const previousGateway = this.baseUrl;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const clearing = this.persist(null);
    if (refreshToken) {
      try {
        await this.rawRequest("POST", "/v1/auth/logout", { body: { refreshToken }, signal: controller.signal }, previousGateway);
      } catch {
        // 登出失败不阻塞本机清会话
      }
    }
    clearTimeout(timeout);
    await clearing;
  }

  // ---------- 第三方授权（Codex 式浏览器授权 + 轮询取会话） ----------

  /** 云端可用的第三方登录方式 */
  public async oauthProviders(): Promise<Array<{ id: OAuthProvider; configured: boolean }>> {
    const json = await withLoginTimeout((signal) =>
      this.rawRequest<{ providers?: Array<{ id?: string; configured?: boolean }> }>(
        "GET", "/v1/auth/oauth/providers", { signal }
      )
    );
    return (json.providers ?? [])
      .filter((item) => item.id === "github" || item.id === "google")
      .map((item) => ({ id: item.id as OAuthProvider, configured: item.configured !== false }));
  }

  public async startOAuth(provider: OAuthProvider): Promise<{ flowId: string; authUrl: string }> {
    return await withLoginTimeout((signal) =>
      this.rawRequest<{ flowId: string; authUrl: string }>("POST", "/v1/auth/oauth/desktop-start", { signal, body: { provider } })
    );
  }

  /** 轮询授权结果；成功后立刻落盘会话 */
  public async pollOAuth(flowId: string): Promise<OAuthPollResult> {
    const gateway = this.baseUrl;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const json = await this.rawRequest<OAuthPollResult>(
        "GET",
        `/v1/auth/oauth/desktop-poll?flow_id=${encodeURIComponent(flowId)}`,
        { signal: controller.signal },
        gateway
      );
      if (this.baseUrl !== gateway) throw new Error("服务器已变更，请重新授权");
      if (json.status === "success" && json.session) await this.persist(json.session);
      return json;
    } finally {
      clearTimeout(timeout);
    }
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
    images?: Array<{ mimeType: string; data: string }>;
    /** 本地稳定消息 id：重试复用，服务端据此避免重复落库。 */
    clientMessageId?: string | null;
    signal?: AbortSignal;
    onConversationId?: (conversationId: string) => void;
    onDelta: (text: string) => void;
    onReasoningDelta?: (text: string) => void;
  }): Promise<{ conversationId: string | null }> {
    const content =
      params.images && params.images.length > 0
        ? [
            ...(params.message.trim() ? [{ type: "text", text: params.message }] : []),
            ...params.images.map((img) => ({
              type: "image_url",
              image_url: { url: `data:${img.mimeType};base64,${img.data}` }
            }))
          ]
        : params.message;

    const payloadBody = JSON.stringify({
      model: params.model,
      messages: [{ role: "user", content }],
      stream: true,
      persist: true,
      ...(params.conversationId ? { conversationId: params.conversationId } : {}),
      ...(params.clientMessageId ? { clientMessageId: params.clientMessageId } : {})
    });

    const FIRST_BYTE_TIMEOUT_MS = 60_000;
    const IDLE_CHUNK_TIMEOUT_MS = 90_000;
    const streamController = new AbortController();
    let timedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const armTimer = (ms: number) => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        streamController.abort();
      }, ms);
    };
    const clearTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const onExternalAbort = () => streamController.abort();
    if (params.signal?.aborted) {
      streamController.abort();
    } else {
      params.signal?.addEventListener("abort", onExternalAbort, { once: true });
    }

    const gateway = this.baseUrl;
    const userId = this.session?.user.id;
    const assertCurrent = () => {
      if (this.baseUrl !== gateway || !userId || this.session?.user.id !== userId) {
        throw new RpcError(CLOUD_ERRORS.UNAUTHORIZED, "登录状态已变化");
      }
    };
    const openStream = async (token: string): Promise<Response> => {
      assertCurrent();
      try {
        return await streamingFetch(`${gateway}/v1/ai/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            Authorization: `Bearer ${token}`
          },
          body: payloadBody,
          signal: streamController.signal
        });
      } catch (err) {
        if (timedOut) throw new RpcError(-32603, "模型响应超时，请稍后重试");
        if (params.signal?.aborted) throw err;
        throw unreachableError(gateway);
      }
    };

    try {
      armTimer(FIRST_BYTE_TIMEOUT_MS);
      const token = await this.validAccessToken();
      let response = await openStream(token);

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        const err = errorFrom(response.status, safeJson(text), text);
        if (response.status === 401 || err.code === CLOUD_ERRORS.UNAUTHORIZED) {
          assertCurrent();
          const fresh = await this.refresh(true);
          armTimer(FIRST_BYTE_TIMEOUT_MS);
          response = await openStream(fresh.accessToken);
          if (!response.ok) {
            const retryText = await response.text().catch(() => "");
            throw errorFrom(response.status, safeJson(retryText), retryText);
          }
        } else {
          throw err;
        }
      }

      const conversationId = response.headers.get("x-conversation-id");
      if (conversationId) params.onConversationId?.(conversationId);

      // 兼容网关或代理返回非 SSE 的 JSON 响应（含 200 错误体或非流式补全）
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("application/json")) {
        const text = await response.text().catch(() => "");
        const json = safeJson(text);
        if (!json) throw new RpcError(-32603, "模型返回了无法解析的响应");
        const parsed = parseChatStreamPayload(json);
        if (parsed.error) throw new RpcError(parsed.error.code, parsed.error.message);
        if (parsed.reasoning) params.onReasoningDelta?.(parsed.reasoning);
        if (parsed.content) params.onDelta(parsed.content);
        if (!parsed.reasoning && !parsed.content) {
          throw new RpcError(-32603, "模型未返回有效回复，请重试");
        }
        return { conversationId };
      }

      const body = response.body;
      if (!body) throw new RpcError(-32603, "响应没有事件流");

      const reader = body.getReader();
      const decode = createUtf8StreamDecoder();
      let failure: RpcError | null = null;
      let receivedOutput = false;
      let rawBuffer = "";

      const parser = createSseParser((payload) => {
        const json = safeJson(payload);
        if (!json) return;
        const parsed = parseChatStreamPayload(json);
        if (parsed.error) {
          failure = new RpcError(parsed.error.code, parsed.error.message);
          return;
        }
        if (parsed.reasoning.length > 0) {
          receivedOutput = true;
          params.onReasoningDelta?.(parsed.reasoning);
        }
        if (parsed.content.length > 0) {
          receivedOutput = true;
          params.onDelta(parsed.content);
        }
      });

      try {
        for (;;) {
          armTimer(receivedOutput ? IDLE_CHUNK_TIMEOUT_MS : FIRST_BYTE_TIMEOUT_MS);
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (err) {
            if (timedOut) throw new RpcError(-32603, "模型响应超时，请稍后重试");
            throw err;
          }
          if (chunk.done) break;
          if (chunk.value) {
            const decoded = decode(chunk.value);
            if (!receivedOutput && rawBuffer.length < 4096) rawBuffer += decoded;
            parser.feed(decoded);
          }
          if (failure || parser.done) break;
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
      if (!receivedOutput) {
        // 若代理未设 content-type 却直接返回了 JSON 错误体，提取出来呈现给用户
        const fallbackJson = safeJson(rawBuffer.trim());
        if (fallbackJson) {
          const parsed = parseChatStreamPayload(fallbackJson);
          if (parsed.error) throw new RpcError(parsed.error.code, parsed.error.message);
          if (parsed.reasoning) params.onReasoningDelta?.(parsed.reasoning);
          if (parsed.content) params.onDelta(parsed.content);
          if (parsed.reasoning || parsed.content) return { conversationId };
        }
        throw new RpcError(-32603, "模型未返回有效回复，请重试");
      }
      return { conversationId };
    } finally {
      clearTimer();
      params.signal?.removeEventListener("abort", onExternalAbort);
    }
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
  public async fetchConversations(): Promise<ChatConversationSummary[]> {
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
      historyRevision: result.historyRevision,
      conversationId: result.conversationId,
      messages: result.messages ?? [],
      hasMore: result.hasMore === true,
      nextCursor: result.nextCursor ?? null
    };
  }

  /** @deprecated 仅返回最近一页；长会话请使用 fetchMessagePage 的 before 游标。 */
  public async fetchConversationMessages(conversationId: string): Promise<ChatHistoryMessage[]> {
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

  /** Upgrade pre-account-scoped device keys only after checking the authenticated relay. */
  public async listPairingProofs(): Promise<PairingProof[]> {
    const result = await withLoginTimeout(signal =>
      this.authedRequest<{ pairings?: PairingProof[] }>("GET", "/v1/remote/pairings", { signal }));
    return Array.isArray(result.pairings) ? result.pairings : [];
  }

  // ---------- 云端任务历史（只读；实时控制仍走 RemoteEngineClient） ----------

  public async fetchCloudTasks(options: {
    limit?: number;
    deviceId?: string;
    archived?: boolean;
    cursor?: string | null;
    signal?: AbortSignal;
  } = {}): Promise<CloudTaskPage> {
    const result = await this.authedRequest<Partial<CloudTaskPage>>(
      "GET",
      `/v1/history/tasks${historyQuery({
        limit: options.limit ?? 50,
        deviceId: options.deviceId,
        archived: options.archived === true,
        cursor: options.cursor
      })}`,
      { signal: options.signal }
    );
    return {
      tasks: result.tasks ?? [],
      hasMore: result.hasMore === true,
      nextCursor: result.nextCursor ?? null
    };
  }

  public async fetchCloudTask(deviceId: string, taskId: string, signal?: AbortSignal): Promise<CloudTaskDetail> {
    return await this.authedRequest<CloudTaskDetail>(
      "GET",
      `/v1/history/tasks/${encodeURIComponent(deviceId)}/${encodeURIComponent(taskId)}`,
      { signal }
    );
  }

  public async fetchCloudTaskEvents(
    deviceId: string,
    taskId: string,
    options: { limit?: number; beforeSeq?: number | null; signal?: AbortSignal } = {}
  ): Promise<CloudTaskEventPage> {
    const result = await this.authedRequest<Partial<CloudTaskEventPage>>(
      "GET",
      `/v1/history/tasks/${encodeURIComponent(deviceId)}/${encodeURIComponent(taskId)}/events${historyQuery({
        limit: options.limit ?? 200,
        beforeSeq: options.beforeSeq
      })}`,
      { signal: options.signal }
    );
    return {
      historyRevision: result.historyRevision,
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

  // ---------- 云端记忆 ----------

  private memoryPreferences(data: Partial<ChatMemoryPreferences>): ChatMemoryPreferences {
    if (typeof data.memoryEnabled !== "boolean" || typeof data.memoryAutoGenerate !== "boolean"
        || typeof data.memoryRevision !== "string" || !/^\d{1,19}$/.test(data.memoryRevision)) {
      throw new RpcError(-32603, "当前中继尚不支持独立记忆开关，请升级后刷新。");
    }
    return {
      memoryEnabled: data.memoryEnabled,
      memoryAutoGenerate: data.memoryEnabled && data.memoryAutoGenerate,
      memoryRevision: data.memoryRevision
    };
  }

  public async fetchMemories(): Promise<{ memories: ChatMemoryItem[]; preferences: ChatMemoryPreferences }> {
    const result = await this.authedRequest<Partial<ChatMemoryPreferences> & { memories?: ChatMemoryItem[] }>(
      "GET", "/v1/chat/memories"
    );
    if (!Array.isArray(result.memories)) throw new RpcError(-32603, "记忆列表返回不完整");
    return { memories: result.memories, preferences: this.memoryPreferences(result) };
  }

  public async deleteMemory(memoryId: string): Promise<void> {
    await this.authedRequest("DELETE", `/v1/chat/memories/${encodeURIComponent(memoryId)}`);
  }

  /** 清空全部记忆条目（保留对话历史） */
  public async clearMemories(): Promise<void> {
    await this.authedRequest("DELETE", "/v1/chat/memories");
  }

  public async updateMemoryPreferences(preferences: ChatMemoryPreferences): Promise<ChatMemoryPreferences> {
    const result = await this.authedRequest<Partial<ChatMemoryPreferences>>("PATCH", "/v1/chat/prefs", {
      body: preferences
    });
    return this.memoryPreferences(result);
  }

  /** 清空该账号在云端的全部会话与记忆 */
  public async clearChatData(): Promise<void> {
    await this.authedRequest("DELETE", "/v1/chat/data");
  }

  public async fetchBillingOverview(): Promise<ChatBillingOverview> {
    const data = await this.authedRequest<Partial<ChatBillingOverview> | null>("GET", "/v1/billing/overview");
    if (!data || typeof data.plan?.id !== "string" || typeof data.plan?.name !== "string" ||
        !Number.isFinite(data.balance) || !Number.isFinite(data.usage30d?.requests) || !Number.isFinite(data.usage30d?.credits)) {
      throw new RpcError(-32603, "服务器返回的账单数据不完整");
    }
    return data as ChatBillingOverview;
  }

  /** 云端语音转文字：POST /v1/ai/audio/transcriptions */
  public async transcribeAudio(params: {
    audioBase64: string;
    mimeType?: string;
    language?: string;
  }): Promise<{ text: string; via: string }> {
    return await this.authedRequest<{ text: string; via: string }>("POST", "/v1/ai/audio/transcriptions", {
      body: params
    });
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
      if (this.session?.refreshToken !== current.refreshToken) {
        throw new RpcError(CLOUD_ERRORS.UNAUTHORIZED, "登录状态已变化");
      }
      await this.persist(fresh);
      return fresh;
    })();
    this.refreshing = task;
    try {
      return await task;
    } catch (err) {
      // refreshToken 已失效（旋转作废 / 全端下线）：清会话回登录页
      if (
        this.session?.refreshToken === current.refreshToken &&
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

  // ---------- 离线远控指令邮箱 / 云端回退执行 / 跨宿主分布式队列 ----------

  public async enqueueOfflineCommand(input: {
    hostId: string;
    pairingId?: string;
    clientCommandId?: string;
    actionType:
      | "task.start"
      | "task.enqueue"
      | "task.followUp"
      | "task.cancel"
      | "approval.resolve"
      | "task.reviewBotResult"
      | "worktree.apply"
      | "worktree.discard";
    targetTaskId?: string;
    payload?: Record<string, unknown>;
    sealedEnvelope?: {
      v: 1;
      ephemeralPublicKeyB64: string;
      ivB64: string;
      ciphertextB64: string;
      pairingId: string;
    };
    ttlMs?: number;
  }): Promise<{ command: Record<string, unknown>; deduplicated: boolean }> {
    return this.authedRequest("POST", "/v1/remote/offline-commands", { body: input });
  }

  public async listOfflineCommands(params: { hostId?: string; status?: string; limit?: number } = {}): Promise<{
    commands: Array<Record<string, unknown>>;
  }> {
    return this.authedRequest("GET", `/v1/remote/offline-commands${historyQuery(params)}`);
  }

  public async cancelOfflineCommand(commandId: string): Promise<{ cancelled: boolean }> {
    return this.authedRequest("DELETE", `/v1/remote/offline-commands/${encodeURIComponent(commandId)}`);
  }

  public async runCloudFallbackTask(input: {
    prompt: string;
    title?: string;
    model?: string;
    taskId?: string;
    mode?: "cloud-only" | "fallback";
  }): Promise<{
    taskId: string;
    deviceId: string;
    round: number;
    status: "running" | "completed" | "failed";
    answer?: string;
    model?: string;
    createdAt: number;
    updatedAt: number;
  }> {
    return this.authedRequest("POST", "/v1/remote/cloud-tasks", { body: input });
  }

  public async enqueueDistributedTask(input: {
    prompt: string;
    workspaceHint?: string;
    requiredCapabilities?: string[];
    targetHostId?: string;
    priority?: number;
    claimMode?: "auto" | "manual";
    expertId?: string;
    idempotencyKey?: string;
  }): Promise<{ task: Record<string, unknown>; deduplicated: boolean }> {
    return this.authedRequest("POST", "/v1/queue/tasks", { body: input });
  }

  public async listDistributedTasks(params: { status?: string; limit?: number } = {}): Promise<{
    tasks: Array<Record<string, unknown>>;
  }> {
    return this.authedRequest("GET", `/v1/queue/tasks${historyQuery(params)}`);
  }

  public async cancelDistributedTask(taskId: string): Promise<{ cancelled: boolean }> {
    return this.authedRequest("DELETE", `/v1/queue/tasks/${encodeURIComponent(taskId)}`);
  }

  // ---------- HTTP 基建 ----------

  private async rawRequest<T>(method: string, path: string, options: RequestOptions = {}, baseUrl = this.baseUrl): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (options.bearer) headers.Authorization = `Bearer ${options.bearer}`;
    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: options.signal
      });
    } catch (err) {
      if (options.signal?.aborted) throw err;
      throw unreachableError(baseUrl);
    }
    const text = await response.text();
    const json = text ? safeJson(text) : null;
    if (!response.ok) throw errorFrom(response.status, json, text);
    return (json ?? {}) as T;
  }

  /** 带 Bearer 的请求：401 时静默刷新后重试一次 */
  private async authedRequest<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const gateway = this.baseUrl;
    const userId = this.session?.user.id;
    const assertCurrent = () => {
      if (this.baseUrl !== gateway || !userId || this.session?.user.id !== userId) {
        throw new RpcError(CLOUD_ERRORS.UNAUTHORIZED, "登录状态已变化");
      }
    };
    const token = await this.validAccessToken();
    assertCurrent();
    try {
      return await this.rawRequest<T>(method, path, { ...options, bearer: token }, gateway);
    } catch (err) {
      if (err instanceof RpcError && err.code === CLOUD_ERRORS.UNAUTHORIZED) {
        assertCurrent();
        const fresh = await this.refresh(true);
        assertCurrent();
        return await this.rawRequest<T>(method, path, { ...options, bearer: fresh.accessToken }, gateway);
      }
      throw err;
    }
  }
}
