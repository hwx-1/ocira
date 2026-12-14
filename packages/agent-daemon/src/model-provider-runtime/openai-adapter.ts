import type {
  ProviderEndpointConfig,
  ProviderModel,
  ProviderStreamEvent,
  ProviderUsage
} from "./protocol.js";
import { retryableFailure } from "../model-pool/model-retry.js";

interface OpenAIToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIStreamChunk {
  error?: { message?: string; type?: string; code?: string };
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: OpenAIToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  } | null;
}

const FINISH_REASONS = new Set(["stop", "length", "tool-calls", "content-filter"]);

/** 无 AI SDK 依赖的 OpenAI Chat Completions SSE 客户端，运行于 Provider 子进程。 */
export class OpenAICompatibleProvider {
  private config: ProviderEndpointConfig = {};
  private readonly allowedHosts: string[];

  constructor(options: { allowedHosts?: string[] } = {}) {
    this.allowedHosts = options.allowedHosts ?? [];
  }

  public configure(raw: unknown): void {
    const config = (raw ?? {}) as ProviderEndpointConfig;
    if (config.baseUrl !== undefined) {
      const url = new URL(config.baseUrl);
      const local = ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
      if (url.protocol !== "https:" && !(config.allowInsecureLocalhost && local && url.protocol === "http:")) {
        throw Object.assign(new Error("Provider baseUrl 仅允许 HTTPS（显式本地 HTTP 除外）"), { code: "INVALID_PARAMS" });
      }
      const allowedHosts = config.allowedHosts ?? this.allowedHosts;
      if (allowedHosts.length > 0 && !allowedHosts.includes(url.hostname)) {
        throw Object.assign(new Error("UNAUTHORIZED: Provider 端点主机未获授权"), { code: "UNAUTHORIZED" });
      }
      if (url.username || url.password || url.searchParams.has("api_key")) {
        throw Object.assign(new Error("凭证必须通过 apiKey 配置，不能放在 URL 中"), { code: "INVALID_PARAMS" });
      }
    }
    this.config = config;
  }

  public async listModels(): Promise<ProviderModel[]> {
    if (this.config.models?.length) return this.config.models;
    if (!this.config.baseUrl) throw Object.assign(new Error("尚未配置 Provider 模型目录或 baseUrl"), { code: "UNAVAILABLE" });
    const response = await this.fetch(`${this.baseUrl()}/models`, { method: "GET" });
    if (!response.ok) throw await this.upstreamError(response);
    const body = await response.json() as { data?: Array<{ id?: string }> };
    return (body.data ?? []).filter((item) => typeof item.id === "string").map((item) => ({
      id: item.id!,
      displayName: item.id!,
      capabilities: ["tool_use", "structured_output"]
    }));
  }

  public async probe(): Promise<unknown> {
    const started = Date.now();
    const models = await this.listModels();
    return { ok: true, latencyMs: Date.now() - started, models };
  }

  public async generate(params: {
    model: string;
    system?: string;
    messages: Array<{
      role: "system" | "user" | "assistant" | "tool";
      content: string;
      toolCallId?: string;
      toolCalls?: Array<{ id: string; name: string; arguments: string }>;
    }>;
    tools?: Array<{ name: string; description?: string; parameters: Record<string, unknown> }>;
    temperature?: number;
    maxOutputTokens?: number;
  }, emit: (event: ProviderStreamEvent) => void, signal: AbortSignal): Promise<{ usage?: ProviderUsage }> {
    if (!this.config.baseUrl) throw Object.assign(new Error("尚未配置 Provider baseUrl"), { code: "INVALID_PARAMS" });
    const messages = [
      ...(params.system ? [{ role: "system", content: params.system }] : []),
      ...params.messages.map((message) => ({
        role: message.role,
        content: message.content,
        ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
        ...(message.toolCalls ? {
          tool_calls: message.toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.arguments }
          }))
        } : {})
      }))
    ];
    const response = await this.fetch(`${this.baseUrl()}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model: params.model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        ...(params.tools?.length ? {
          tools: params.tools.map((tool) => ({
            type: "function",
            function: { name: tool.name, description: tool.description, parameters: tool.parameters }
          }))
        } : {}),
        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
        ...(params.maxOutputTokens !== undefined ? { max_tokens: params.maxOutputTokens } : {})
      })
    }, signal);
    if (!response.ok) throw await this.upstreamError(response);
    if (!response.body) throw Object.assign(new Error("上游未返回响应流"), { code: "UNAVAILABLE" });

    const decoder = new TextDecoder();
    let buffer = "";
    let usage: ProviderUsage | undefined;
    let finishReason: string | undefined;
    const toolCalls = new Map<number, { id: string; name: string; args: string }>();

    const consume = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const data = trimmed.slice(5).trim();
      if (!data || data === "[DONE]") return;
      let chunk: OpenAIStreamChunk;
      try {
        chunk = JSON.parse(data) as OpenAIStreamChunk;
      } catch {
        throw Object.assign(new Error("上游返回了无法解析的 SSE 数据"), { code: "UPSTREAM_ERROR" });
      }
      if (chunk.error) {
        throw Object.assign(new Error(chunk.error.message || "上游模型错误"), {
          code: chunk.error.code === "rate_limit_exceeded" ? "RATE_LIMITED" : "UPSTREAM_ERROR"
        });
      }
      if (chunk.usage) {
        usage = {
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
          ...(chunk.usage.prompt_tokens_details?.cached_tokens !== undefined
            ? { cachedInputTokens: chunk.usage.prompt_tokens_details.cached_tokens } : {})
        };
        emit({ type: "usage", usage });
      }
      const choice = chunk.choices?.[0];
      if (!choice) return;
      if (choice.delta?.content) emit({ type: "text-delta", text: choice.delta.content });
      for (const delta of choice.delta?.tool_calls ?? []) {
        const index = delta.index ?? 0;
        const current = toolCalls.get(index) ?? { id: "", name: "", args: "" };
        if (delta.id) current.id = delta.id;
        if (delta.function?.name) current.name += delta.function.name;
        if (delta.function?.arguments) current.args += delta.function.arguments;
        toolCalls.set(index, current);
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    };

    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          consume(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
      }
      if (buffer.trim()) consume(buffer);
    } finally {
      reader.releaseLock();
    }

    for (const call of toolCalls.values()) {
      if (!call.id || !call.name) throw Object.assign(new Error("上游工具调用缺少 id 或函数名"), { code: "UPSTREAM_ERROR" });
      // 保持参数字符串原样；宿主执行前必须 JSON.parse 并按工具 schema 校验。
      emit({ type: "tool-call", id: call.id, name: call.name, arguments: call.args || "{}" });
    }
    if (!finishReason) throw Object.assign(new Error("上游连接结束但没有返回完成信号，回复未完成"), { code: "UNAVAILABLE" });
    const normalizedReason = finishReason === "tool_calls" ? "tool-calls" : finishReason === "content_filter" ? "content-filter" : finishReason;
    const reason = FINISH_REASONS.has(normalizedReason) ? normalizedReason as "stop" | "length" | "tool-calls" | "content-filter" : "unknown";
    emit({ type: "finish", finishReason: reason, ...(usage ? { usage } : {}) });
    return { ...(usage ? { usage } : {}) };
  }

  private baseUrl(): string {
    return this.config.baseUrl!.replace(/\/+$/, "");
  }

  private async fetch(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const headers = new Headers(this.config.headers);
    headers.set("content-type", "application/json");
    if (this.config.apiKey) headers.set("authorization", `Bearer ${this.config.apiKey}`);
    try {
      return await fetch(url, { ...init, headers, signal });
    } catch (error) {
      if (signal?.aborted) throw Object.assign(new Error("generation cancelled"), { code: "CANCELLED" });
      throw Object.assign(new Error(`Provider 网络请求失败: ${error instanceof Error ? error.message : String(error)}`), {
        code: "UNAVAILABLE"
      });
    }
  }

  private async upstreamError(response: Response): Promise<Error & { code: string }> {
    let message = `上游 HTTP ${response.status}`;
    let upstreamCode: string | undefined;
    try {
      const body = await response.json() as { error?: { message?: string; code?: string } };
      if (body.error?.message) message = body.error.message;
      upstreamCode = body.error?.code;
    } catch { /* 不读取或回显可能包含敏感信息的长响应体 */ }
    const transient = retryableFailure({ status: response.status, headers: response.headers, message, code: upstreamCode });
    const code = transient ? (response.status === 429 ? "RATE_LIMITED" : "UNAVAILABLE")
      : response.status === 401 || response.status === 403 ? "UNAUTHORIZED" : "UPSTREAM_ERROR";
    return Object.assign(new Error(message.slice(0, 1000)), { code, retryAfterMs: transient?.retryAfterMs });
  }
}
