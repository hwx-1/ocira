import type { CoreMessage } from "ai";
import { ThinkStreamSplitter } from "./think-stream.js";

type TextPart = { type: string; replacement?: unknown; removeChars?: number; textDelta?: string; finishReason?: string; usage?: { promptTokens?: number; completionTokens?: number }; error?: unknown };

/** Replay corrections are relative to one model step, not the whole turn or previous continuations. */
export function replaceTextStep(text: string, part: TextPart): string {
  if (part.type !== "step-finish" || typeof part.replacement !== "string") return text;
  return text.slice(0, Math.max(0, text.length - (part.removeChars ?? 0))) + part.replacement;
}

/**
 * Keep the public draft, continuation history and persisted answer in the same coordinate system.
 * Count only visible JS string units. A successful replay may replace a draft with the empty string
 * or discard an unterminated think tag, so parse it from a fresh state and skip the old tail.
 */
export async function* publicTextStream(source: AsyncIterable<TextPart>): AsyncIterable<TextPart> {
  let splitter = new ThinkStreamSplitter();
  let visibleLength = 0;
  const marker = { type: "reasoning", textDelta: "…" };
  for await (const part of source) {
    if (part.type === "text-delta") {
      const { thinking, text } = splitter.push(part.textDelta);
      if (thinking) yield marker;
      if (text) {
        visibleLength += text.length;
        yield { type: "text-delta", textDelta: text };
      }
      continue;
    }
    if (part.type === "reasoning") {
      if (part.textDelta) yield marker;
      continue;
    }
    if (part.type === "step-finish" || part.type === "finish") {
      if (part.type === "step-finish" && typeof part.replacement === "string") {
        const fresh = new ThinkStreamSplitter();
        const replacement = fresh.push(part.replacement).text + fresh.flush().text;
        yield { ...part, replacement, removeChars: visibleLength };
      } else {
        const tail = splitter.flush();
        if (tail.thinking) yield marker;
        if (tail.text) yield { type: "text-delta", textDelta: tail.text };
        yield part;
      }
      visibleLength = 0;
      splitter = new ThinkStreamSplitter();
      continue;
    }
    yield part;
  }
}

/** Continue truncated text-only turns; never replay a tool call or fall back mid-turn. */
export async function* continueTextStream(
  initial: CoreMessage[],
  start: (messages: CoreMessage[]) => AsyncIterable<TextPart>,
  signal?: AbortSignal,
  maxContinuations = 3
): AsyncIterable<TextPart> {
  const messages = [...initial];
  for (let attempt = 0; ; attempt++) {
    let segment = "";
    let finish: TextPart | undefined;
    for await (const part of publicTextStream(start(messages))) {
      if (part.type === "text-delta" && typeof part.textDelta === "string") segment += part.textDelta;
      if (part.type === "step-finish") segment = replaceTextStep(segment, part);
      if (part.type === "finish") { finish = part; continue; }
      yield part;
    }
    if (signal?.aborted) return;
    if (!finish) throw new Error("模型连接结束但没有完成信号，回复未完成。");
    if (finish.finishReason === "unknown") throw new Error("模型返回未知结束原因，无法确认回复已完成。");
    if (finish.finishReason === "content-filter") throw new Error("回复被内容过滤中断，未完成。");
    if (finish.finishReason === "tool-calls") throw new Error("模型请求了当前对话不支持的工具，回复未完成。");
    if (finish.finishReason !== "length") { yield finish; return; }
    if (!segment || attempt >= maxContinuations) throw new Error("回复达到长度限制，自动续写未能完成。请继续追问或切换模型。");
    messages.push({ role: "assistant", content: segment });
    messages.push({ role: "user", content: "请从刚才中断的位置继续，不要重复已有内容，直到完整回答。" });
  }
}
