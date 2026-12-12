import { webConfig } from "./app-config";
import { ensureAccessToken } from "./cloud-api";

/**
 * 云网关对话通道（OpenAI 兼容）：一个账号通 Web / 桌面 / 手机，无需任何设备接入。
 * 平台厂商 Key 只在云端，浏览器只持有账号 accessToken。
 */

export interface CloudModel {
  id: string;
  displayName: string;
  /** 每 1K token 算力点单价；0/0 = 免费模型 */
  inputPer1k: number;
  outputPer1k: number;
  free: boolean;
  /** 能力标签，与桌面模型池同源（reasoning / coding / fast / vision / tool_use / structured_output） */
  capabilities: string[];
  contextWindow: number;
  priceTier?: "free" | "low" | "standard" | "premium";
}

interface GatewayError {
  error?: { code?: number; message?: string };
}

async function gatewayError(res: Response, fallback: string): Promise<never> {
  const data = (await res.json().catch(() => ({}))) as GatewayError;
  throw new Error(data.error?.message ?? `${fallback}（${res.status}）`);
}

/** GET /v1/ai/models — 账号可见的官方模型目录 */
export async function fetchCloudModels(): Promise<CloudModel[]> {
  const token = await ensureAccessToken();
  const res = await fetch(`${webConfig.cloudApiUrl}/v1/ai/models`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) await gatewayError(res, "拉取模型目录失败");
  const data = (await res.json()) as {
    data?: Array<{
      id?: string;
      display_name?: string;
      capabilities?: string[];
      context_window?: number;
      price_tier?: CloudModel["priceTier"];
      pricing?: { input_per_1k?: number; output_per_1k?: number };
      available?: boolean;
    }>;
  };
  return (data.data ?? [])
    .filter((m) => typeof m.id === "string" && m.id.length > 0 && m.available !== false)
    .map((m) => {
      const inputPer1k = m.pricing?.input_per_1k ?? 0;
      const outputPer1k = m.pricing?.output_per_1k ?? 0;
      return {
        id: m.id as string,
        displayName: m.display_name || (m.id as string),
        inputPer1k,
        outputPer1k,
        free: inputPer1k === 0 && outputPer1k === 0,
        capabilities: m.capabilities ?? [],
        contextWindow: m.context_window ?? 128_000,
        priceTier: m.price_tier
      };
    });
}

export interface CloudChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface StreamCloudChatOptions {
  model: string;
  messages: CloudChatMessage[];
  signal?: AbortSignal;
  /** 落库模式由服务端保存本轮用户消息与完整回答，并以云端历史作为上下文。 */
  persist?: boolean;
  conversationId?: string | null;
  /** 客户端稳定消息 ID：同一文本重试时复用，服务端据此避免重复落库。 */
  clientMessageId?: string | null;
  /** 响应头到达即绑定，避免流中断后丢失首个新会话 id。 */
  onConversationId?: (conversationId: string) => void;
  onDelta: (delta: string) => void;
}

/** POST /v1/ai/chat/completions（SSE）— 逐块回传增量文本，并返回云端会话 id。 */
export async function streamCloudChat(
  options: StreamCloudChatOptions
): Promise<{ conversationId: string | null }> {
  const token = await ensureAccessToken();
  const res = await fetch(`${webConfig.cloudApiUrl}/v1/ai/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      model: options.model,
      messages: options.messages,
      stream: true,
      ...(options.persist ? { persist: true } : {}),
      ...(options.conversationId ? { conversationId: options.conversationId } : {}),
      ...(options.clientMessageId ? { clientMessageId: options.clientMessageId } : {})
    }),
    signal: options.signal
  });
  if (!res.ok) await gatewayError(res, "对话请求失败");
  const conversationId = res.headers.get("X-Conversation-Id");
  if (conversationId) options.onConversationId?.(conversationId);
  if (!res.body) throw new Error("对话响应不支持流式输出");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let chunk: { choices?: Array<{ delta?: { content?: string } }>; error?: { message?: string } };
      try {
        chunk = JSON.parse(payload);
      } catch {
        continue; // 心跳 / 非 JSON 行
      }
      if (chunk.error?.message) throw new Error(chunk.error.message);
      const delta = chunk.choices?.[0]?.delta?.content;
      if (typeof delta === "string" && delta) options.onDelta(delta);
    }
  }
  return { conversationId };
}
