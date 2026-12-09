import { once } from "node:events";
import type { ServerResponse } from "node:http";

export interface ChatUsage {
  inputTokens?: number;
  outputTokens?: number;
  outputChars: number;
}

export function updateUsage(target: ChatUsage, usage: unknown) {
  if (typeof usage !== "object" || usage === null) return;
  const { prompt_tokens, completion_tokens } = usage as Record<string, unknown>;
  if (typeof prompt_tokens === "number" && Number.isInteger(prompt_tokens) && prompt_tokens >= 0) {
    target.inputTokens = prompt_tokens;
  }
  if (typeof completion_tokens === "number" && Number.isInteger(completion_tokens) && completion_tokens >= 0) {
    target.outputTokens = completion_tokens;
  }
}

function readFrame(frame: string, usage: ChatUsage) {
  const data = frame.split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  if (!data) return { output: false, finished: false, done: false };
  if (data === "[DONE]") return { output: false, finished: true, done: true };

  const chunk = JSON.parse(data) as {
    error?: unknown;
    usage?: unknown;
    choices?: { delta?: Record<string, unknown>; finish_reason?: string | null }[];
  };
  if (chunk.error) throw new Error("上游返回流式错误");
  updateUsage(usage, chunk.usage);
  let output = false;
  let finished = false;
  for (const choice of chunk.choices ?? []) {
    const delta = choice.delta ?? {};
    if (typeof delta.content === "string") usage.outputChars += delta.content.length;
    if (delta.tool_calls) usage.outputChars += JSON.stringify(delta.tool_calls).length;
    finished ||= Boolean(choice.finish_reason);
    output ||= Boolean(delta.content || delta.tool_calls || delta.function_call || delta.reasoning_content || delta.refusal);
  }
  return { output, finished, done: false };
}

/** 验证首个有效 SSE 事件后才提交响应，此前可以尝试同型号备用通道。 */
export async function forwardChatStream(
  body: ReadableStream<Uint8Array>,
  res: ServerResponse,
  signal: AbortSignal,
  usage: ChatUsage,
  onStart: () => void
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let buffer = "";
  let finished = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      if (done && buffer.trim()) frames.push(buffer);
      for (const frame of frames) {
        const state = readFrame(frame, usage);
        finished ||= state.finished;
        pending += frame + "\n\n";
        if (!res.headersSent && (state.output || state.finished)) {
          onStart();
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no"
          });
        }
        if (res.headersSent) {
          if (!res.write(pending)) await once(res, "drain", { signal });
          pending = "";
        }
        if (state.done) return;
      }
      if (buffer.length + pending.length > 1024 * 1024) throw new Error("上游 SSE 事件过大");
      if (done) break;
    }
    if (!res.headersSent || !finished) throw new Error("上游流式响应提前结束");
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
