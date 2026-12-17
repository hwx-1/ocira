import { once } from "node:events";
import type { ServerResponse } from "node:http";
import type { OfficialModelProtocol } from "@myagent/protocol-sdk";

export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  outputChars: number;
  /** 拼接后的正文（对话落库用；通道重试时会重置） */
  text?: string;
  /** Only explicit normal completion permits a memory write, not [DONE] by itself. */
  completedText?: boolean;
}

interface ModelReply {
  error?: unknown;
  status?: string;
  choices?: {
    delta?: Record<string, unknown>;
    message?: { content?: unknown; tool_calls?: unknown; function_call?: unknown; refusal?: unknown };
    finish_reason?: string | null;
  }[];
  output?: unknown[];
  output_text?: unknown;
  candidates?: {
    content?: { parts?: { text?: string; functionCall?: unknown }[] };
    finishReason?: string;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
}

function appendText(usage: ModelUsage, text: string) {
  if (!text) return;
  usage.text = (usage.text ?? "") + text;
}

function tokenCount(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function updateUsage(target: ModelUsage, reply: ModelReply, protocol: OfficialModelProtocol) {
  let input = reply.usage?.prompt_tokens;
  let output = reply.usage?.completion_tokens;
  if (protocol === "responses") {
    input = reply.usage?.input_tokens;
    output = reply.usage?.output_tokens;
  } else if (protocol === "gemini") {
    const { promptTokenCount, candidatesTokenCount, thoughtsTokenCount } = reply.usageMetadata ?? {};
    input = promptTokenCount;
    if (tokenCount(candidatesTokenCount) || tokenCount(thoughtsTokenCount)) {
      output = (candidatesTokenCount ?? 0) + (thoughtsTokenCount ?? 0);
    }
  }
  if (tokenCount(input)) target.inputTokens = input;
  if (tokenCount(output)) target.outputTokens = output;
}

export function readModelReply(value: unknown, usage: ModelUsage, protocol: OfficialModelProtocol) {
  if (!value || typeof value !== "object") throw new Error("上游没有返回推理结果");
  const reply = value as ModelReply;
  updateUsage(usage, reply, protocol);
  const output = protocol === "responses" ? reply.output : protocol === "gemini" ? reply.candidates : reply.choices;
  if (reply.error || reply.status === "failed" || !Array.isArray(output)) throw new Error("上游返回的推理结果不完整");
  if (protocol === "chat-completions") {
    const choice = reply.choices?.length === 1 ? reply.choices[0] : undefined;
    usage.completedText = choice?.finish_reason === "stop"
      && !choice.message?.tool_calls && !choice.message?.function_call && !choice.message?.refusal;
    for (const choice of reply.choices ?? []) {
      if (typeof choice.message?.content === "string") appendText(usage, choice.message.content);
    }
  } else if (protocol === "responses") {
    if (typeof reply.output_text === "string") appendText(usage, reply.output_text);
  } else {
    for (const candidate of reply.candidates ?? []) {
      for (const part of candidate.content?.parts ?? []) {
        if (typeof part.text === "string") appendText(usage, part.text);
      }
    }
  }
}

function readFrame(frame: string, usage: ModelUsage, protocol: OfficialModelProtocol) {
  const data = frame.split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  if (!data) return { output: false, finished: false, done: false };
  if (data === "[DONE]") return { output: false, finished: true, done: true };

  const chunk = JSON.parse(data) as ModelReply & {
    type?: string;
    delta?: string;
    response?: ModelReply;
    item?: { type?: string };
  };
  if (chunk.error) {
    const errObj = typeof chunk.error === "object" && chunk.error !== null ? (chunk.error as { message?: unknown }) : null;
    const msg =
      typeof chunk.error === "string" && chunk.error.trim()
        ? chunk.error.trim()
        : typeof errObj?.message === "string" && errObj.message.trim()
          ? errObj.message.trim()
          : "上游返回流式错误";
    throw new Error(msg);
  }
  if (protocol === "responses") {
    if (chunk.response) updateUsage(usage, chunk.response, protocol);
    if (chunk.type === "error" || chunk.type === "response.failed") throw new Error("上游返回流式错误");
    if (typeof chunk.delta === "string") {
      usage.outputChars += chunk.delta.length;
      appendText(usage, chunk.delta);
    }
    const output = Boolean(chunk.delta) || chunk.item?.type === "function_call";
    const finished = chunk.type === "response.completed" || chunk.type === "response.incomplete";
    return { output, finished, done: finished };
  }
  updateUsage(usage, chunk, protocol);
  let output = false;
  let finished = false;
  if (protocol === "gemini") {
    for (const candidate of chunk.candidates ?? []) {
      finished ||= Boolean(candidate.finishReason);
      for (const part of candidate.content?.parts ?? []) {
        if (typeof part.text === "string") {
          usage.outputChars += part.text.length;
          appendText(usage, part.text);
        }
        if (part.functionCall) usage.outputChars += JSON.stringify(part.functionCall).length;
        output ||= Boolean(part.text || part.functionCall);
      }
    }
    return { output, finished, done: false };
  }
  for (const choice of chunk.choices ?? []) {
    const delta = choice.delta ?? {};
    if (typeof delta.content === "string") {
      usage.outputChars += delta.content.length;
      appendText(usage, delta.content);
    }
    if (delta.tool_calls) usage.outputChars += JSON.stringify(delta.tool_calls).length;
    if (choice.finish_reason) usage.completedText = choice.finish_reason === "stop" && usage.completedText !== false;
    if (delta.tool_calls || delta.function_call || delta.refusal || (chunk.choices?.length ?? 0) > 1) usage.completedText = false;
    finished ||= Boolean(choice.finish_reason);
    output ||= Boolean(
      delta.content ||
        delta.tool_calls ||
        delta.function_call ||
        delta.reasoning_content ||
        delta.reasoning ||
        delta.thinking ||
        delta.reasoning_details ||
        delta.refusal
    );
  }
  return { output, finished, done: false };
}

/** 验证首个有效 SSE 事件后才提交响应，此前可以尝试同型号备用通道。 */
export async function forwardModelStream(
  body: ReadableStream<Uint8Array>,
  res: ServerResponse,
  signal: AbortSignal,
  usage: ModelUsage,
  protocol: OfficialModelProtocol,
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
        const state = readFrame(frame, usage, protocol);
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
