/**
 * SSE 行解析：只关心 `data:` 行，跨分片补齐残行，`[DONE]` 视为流结束标记。
 */
export function createSseParser(onData: (payload: string) => void): {
  feed: (text: string) => void;
  flush: () => void;
  readonly done: boolean;
} {
  let buffer = "";
  let done = false;

  const consume = (line: string) => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      done = true;
      buffer = "";
      return;
    }
    if (!payload) return;
    onData(payload);
  };

  return {
    get done() { return done; },
    feed(text: string) {
      if (done || !text) return;
      buffer += text;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        consume(line);
        index = buffer.indexOf("\n");
      }
    },
    flush() {
      const rest = buffer.replace(/\r$/, "");
      buffer = "";
      if (rest) consume(rest);
    }
  };
}

export interface ParsedChatChunk {
  reasoning: string;
  content: string;
  error?: { code: number; message: string };
}

function extractReasoningDetails(details: unknown): string {
  if (!Array.isArray(details)) return "";
  let out = "";
  for (const item of details) {
    if (!item || typeof item !== "object") continue;
    const record = item as { text?: unknown; summary?: unknown };
    if (typeof record.text === "string" && record.text.length > 0) out += record.text;
    else if (typeof record.summary === "string" && record.summary.length > 0) out += record.summary;
  }
  return out;
}

/**
 * 从单条 OpenAI 兼容 SSE / JSON 响应对象中提取思考增量、正文增量或错误信息。
 * 兼容 reasoning_content / reasoning / thinking / reasoning_details 及非流式 message 回退。
 */
export function parseChatStreamPayload(json: Record<string, unknown>): ParsedChatChunk {
  const rawError = json.error;
  if (typeof rawError === "string" && rawError.trim()) {
    return { reasoning: "", content: "", error: { code: -32603, message: rawError.trim() } };
  }
  if (rawError && typeof rawError === "object") {
    const errObj = rawError as { code?: unknown; message?: unknown };
    const message = typeof errObj.message === "string" && errObj.message.trim() ? errObj.message.trim() : "模型服务返回错误";
    const code = typeof errObj.code === "number" ? errObj.code : -32603;
    return { reasoning: "", content: "", error: { code, message } };
  }
  if (json.type === "error" || json.type === "response.failed") {
    const message =
      typeof json.message === "string" && json.message.trim() ? json.message.trim() : "模型服务返回流式错误";
    return { reasoning: "", content: "", error: { code: -32603, message } };
  }

  const choices = json.choices as
    | Array<{
        delta?: Record<string, unknown>;
        message?: Record<string, unknown>;
      }>
    | undefined;
  const first = choices?.[0];
  const source = first?.delta ?? first?.message;
  if (!source || typeof source !== "object") {
    return { reasoning: "", content: "" };
  }

  const reasoning =
    typeof source.reasoning_content === "string" && source.reasoning_content.length > 0
      ? source.reasoning_content
      : typeof source.reasoning === "string" && source.reasoning.length > 0
        ? source.reasoning
        : typeof source.thinking === "string" && source.thinking.length > 0
          ? source.thinking
          : extractReasoningDetails(source.reasoning_details);

  const content = typeof source.content === "string" ? source.content : "";
  return { reasoning, content };
}
