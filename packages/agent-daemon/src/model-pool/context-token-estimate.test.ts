import { describe, expect, it, vi } from "vitest";
import { compactContext, estimateContextTokens, type ContextMessage } from "../context/compaction.js";
import { ContextSummaryCache } from "../context/summary-cache.js";

// The previous estimator, kept here as a wire-size compatibility oracle.
function previousEstimate(input: unknown) {
  let pictures = 0;
  const json = JSON.stringify(input, (key, value) => {
    const binary = value instanceof Uint8Array || Buffer.isBuffer(value) ||
      (value && typeof value === "object" && value.type === "Buffer" && Array.isArray(value.data));
    if (binary || (key === "image" && (typeof value === "string" || value instanceof URL))) {
      pictures++;
      return "[图片/二进制附件：仅保留占位信息]";
    }
    return value;
  }) ?? "";
  let ascii = 0; let other = 0;
  for (const c of json) { if (c.codePointAt(0)! < 128) ascii++; else other++; }
  return Math.ceil(ascii / 3 + other * 1.2 + pictures * 1024);
}

describe("context estimate hot path", () => {
  it("has identical estimates for escaped controls, BMP, astral, lone surrogates and binary/image placeholders", () => {
    const samples = [
      undefined, null, true, "code\n\t\u0000\u007f",
      "问答試験😺🍎\ud800\udfff\udbffX\udc00",
      [Buffer.from([0, 128, 255]), new Uint8Array([0, 128, 255])],
      { image: new URL("https://example.invalid/path"), text: "附件" },
      { image: "data:image/png;base64,abc", parts: [{ type: "text", text: "引用 \"d\"" }] }
    ];
    for (const value of [...samples, samples]) expect(estimateContextTokens(value)).toBe(previousEstimate(value));
  });

  it("preserves the full uncompressed history and the same cutoff estimate at each array shape", async () => {
    const system = "系统提示：🍎";
    const messages: ContextMessage[] = [
      { role: "user", content: "plain" },
      { role: "assistant", content: "answers \t 🌔 \udbff" },
      { role: "user", content: [{ type: "text", text: "图片" }, { type: "image", image: "data:image/png;base64,abc" }] }
    ];
    for (const toolsDescription of [undefined, [{ name: "读取", description: "🌻" }]]) {
      for (const history of [[], messages.slice(0, 1), messages]) {
        const summarize = vi.fn(async () => "unexpected");
        const options = { system, toolsDescription, messages: history, contextWindow: 128_000, summarize };
        const result = await compactContext(options);
        expect(result.compacted).toBe(false);
        expect(result.messages).toBe(history);
        expect(result.estimatedTokens).toBe(previousEstimate([system, toolsDescription, history]));
        expect(summarize).not.toHaveBeenCalled();
      }
    }
  });

  it("checks equivalent per-attempt counts for initial compression and an exact cached prefix", async () => {
    const system = "你是助手";
    const toolsDescription = [{ name: "document", description: "查阅🌻" }];
    const original = Array.from({ length: 18 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user", content: i === 0 ? "任务 🍎" : "中文的历史".repeat(100)
    }));
    const summarize = vi.fn(async () => "摘要🍎");
    const summaryScope = { cache: new ContextSummaryCache(), identity: ["s1", "model"] };
    const args = { system, toolsDescription, messages: original, contextWindow: 10_000, summarize, summaryScope };
    const first = await compactContext(args);
    expect(first.compacted).toBe(true);
    expect(first.estimatedTokens).toBe(previousEstimate([system, toolsDescription, first.messages]));
    const count = summarize.mock.calls.length;
    const messages = [...original, { role: "assistant", content: "之前🍎" }, { role: "user", content: "请继续" }];
    const next = await compactContext({ ...args, messages });
    expect(next.compacted).toBe(true);
    expect(next.messages.at(-1)).toBe(messages.at(-1));
    expect(next.estimatedTokens).toBe(previousEstimate([system, toolsDescription, next.messages]));
    expect(summarize).toHaveBeenCalledTimes(count);
  });
});
