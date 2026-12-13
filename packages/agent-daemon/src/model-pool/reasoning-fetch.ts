interface CompatibleChatMessage {
  role?: string;
  content?: unknown;
  reasoning_content?: string;
  tool_calls?: Array<{ id?: string }>;
}

/**
 * Observe OpenAI-compatible chat responses without consuming the downstream stream.
 * Re-attaches `reasoning_content` to assistant `tool_calls` turns on subsequent steps
 * so DeepSeek / Kimi / Qwen / GLM BYOK thinking endpoints do not reject or lose
 * chain-of-thought across multi-step tool loops.
 */
async function observeCompatibleReply<T>(
  response: Response,
  stream: boolean,
  onData: (data: T) => void
): Promise<Response> {
  if (!response.ok) return response;
  const readJson = (data: string) => {
    const trimmed = data.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    let value: T;
    try { value = JSON.parse(trimmed) as T; } catch { return; }
    if (value != null) onData(value);
  };
  if (!stream) {
    readJson(await response.clone().text());
    return response;
  }
  if (!response.body) return response;

  const decoder = new TextDecoder();
  let buffer = "";
  const readFrame = (frame: string) => {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data) readJson(data);
  };

  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        const frames = (buffer + decoder.decode(bytes, { stream: true })).split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? "";
        frames.forEach(readFrame);
        controller.enqueue(bytes);
      },
      flush() {
        const tail = buffer + decoder.decode();
        if (tail.trim()) readFrame(tail);
      }
    })
  );

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

export function createCompatibleReasoningFetch(
  baseFetch: typeof fetch = fetch
): typeof fetch {
  const reasoningByToolCallId = new Map<string, string>();

  return async (input, init) => {
    if (typeof init?.body !== "string") return baseFetch(input, init);
    let body: (Record<string, unknown> & { messages?: CompatibleChatMessage[]; tools?: unknown[]; stream?: boolean }) | undefined;
    try {
      body = JSON.parse(init.body) as Record<string, unknown> & {
        messages?: CompatibleChatMessage[];
        tools?: unknown[];
        stream?: boolean;
      };
    } catch {
      return baseFetch(input, init);
    }

    let mutated = false;
    if (Array.isArray(body.messages) && reasoningByToolCallId.size > 0) {
      for (const message of body.messages) {
        if (message.role !== "assistant" || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) continue;
        if (typeof message.reasoning_content === "string") continue;
        const matchedId = message.tool_calls.find((call) => call.id && reasoningByToolCallId.has(call.id))?.id;
        if (!matchedId) continue;
        message.reasoning_content = reasoningByToolCallId.get(matchedId);
        if (message.content === undefined || message.content === null) {
          message.content = "";
        }
        mutated = true;
      }
    }

    const requestInit = mutated ? { ...init, body: JSON.stringify(body) } : init;
    const response = await baseFetch(input, requestInit);
    if (!Array.isArray(body.tools) || body.tools.length === 0) return response;

    let reasoning = "";
    const toolIds = new Set<string>();
    const isStream = body.stream === true || (response.headers.get("Content-Type")?.includes("text/event-stream") ?? false);
    return observeCompatibleReply<{ choices?: Array<{ delta?: CompatibleChatMessage; message?: CompatibleChatMessage }> }>(
      response,
      isStream,
      (data) => {
        const message = data.choices?.[0]?.delta ?? data.choices?.[0]?.message;
        if (!message) return;
        if (typeof message.reasoning_content === "string" && message.reasoning_content) {
          reasoning += message.reasoning_content;
        }
        for (const call of message.tool_calls ?? []) {
          if (call.id) toolIds.add(call.id);
        }
        if (reasoning && toolIds.size > 0) {
          for (const id of toolIds) reasoningByToolCallId.set(id, reasoning);
        }
      }
    );
  };
}
