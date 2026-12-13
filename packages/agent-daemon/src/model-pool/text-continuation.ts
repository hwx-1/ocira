import type { CoreMessage } from "ai";

type TextPart = { type: string; textDelta?: string; finishReason?: string; usage?: { promptTokens?: number; completionTokens?: number }; error?: unknown };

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
    for await (const part of start(messages)) {
      if (part.type === "text-delta" && typeof part.textDelta === "string") segment += part.textDelta;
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
