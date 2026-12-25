import { describe, expect, it, vi } from "vitest";
import { compactContext, estimateContextTokens, type ContextMessage } from "../context/compaction.js";
import { ContextSummaryCache } from "../context/summary-cache.js";

function longChat(): ContextMessage[] {
  return Array.from({ length: 91 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: "阅".repeat(1_000)
  }));
}

function fixture() {
  return {
    messages: longChat(), contextWindow: 128_000, system: "role-A",
    toolsDescription: [{ name: "read" }],
    summaryScope: { cache: new ContextSummaryCache(), identity: ["chat", "A", "route-A"] },
    summarize: vi.fn(async (_input: string) => "摘要"),
    onCompactingChange: vi.fn()
  };
}

describe("exact-prefix runtime checkpoints", () => {
  it("91 条历史首次两次分片摘要；追问直接复用，原始请求和新消息逐条保留，估算与事件准确", async () => {
    const params = fixture();
    const original = structuredClone(params.messages);
    await compactContext(params);
    expect(params.summarize).toHaveBeenCalledTimes(2);
    params.onCompactingChange.mockClear();
    const messages = [...params.messages, { role: "assistant", content: "先前结论" }, { role: "user", content: "继续" }];
    const next = await compactContext({ ...params, messages });
    expect(params.summarize).toHaveBeenCalledTimes(2);
    expect(params.onCompactingChange).not.toHaveBeenCalled();
    expect(params.messages).toEqual(original);
    expect(next.messages[0]).toBe(messages[0]);
    expect(next.messages.slice(-6)).toEqual(messages.slice(-6));
    expect(next.estimatedTokens).toBe(estimateContextTokens([params.system, params.toolsDescription, next.messages]));
  });

  it("会话、模型、系统指令、工具、窗口、原始任务、旧历史有变化时不可复用", async () => {
    for (const change of ["identity", "model", "system", "tools", "window", "root", "history", "shortened"] as const) {
      const params = fixture();
      await compactContext(params);
      params.summarize.mockClear();
      switch (change) {
        case "identity": params.summaryScope.identity[1] = "B"; break;
        case "model": params.summaryScope.identity[2] = "route-B"; break;
        case "system": params.system = "role-B"; break;
        case "tools": params.toolsDescription[0].name = "write"; break;
        case "window": params.contextWindow -= 1; break;
        case "root": params.messages[0].content = "new"; break;
        case "history": params.messages[23].content = "changed"; break;
        case "shortened": params.messages.pop(); break;
      }
      await compactContext(params);
      expect(params.summarize, change).toHaveBeenCalled();
    }
  });

  it("不缓存图片/工具内容；重建有效流水账并强制校验配对、图片内容", async () => {
    const params = fixture();
    params.messages[3] = { role: "assistant", toolCalls: [{ id: "call-1", name: "write", arguments: "{}" }], content: "" };
    params.messages[4] = { role: "tool", toolCallId: "call-1", content: "完成" };
    params.messages[8] = { role: "user", content: [{ type: "image", image: "a".repeat(4096) }] };
    await compactContext(params);
    params.summarize.mockClear();
    const again = await compactContext(params);
    expect(params.summarize).not.toHaveBeenCalled();
    expect(again.messages).toContain(params.messages[8]);
    expect(JSON.stringify(again.messages).match(/call-1/g)).toHaveLength(1);
    params.messages[8] = { role: "user", content: [{ type: "image", image: "b".repeat(4096) }] };
    await compactContext(params);
    expect(params.summarize).toHaveBeenCalled();
    expect(params.summarize.mock.calls.flat().join("")).not.toContain("b".repeat(100));
    params.messages.splice(4, 1);
    await expect(compactContext(params)).rejects.toThrow("配对");
  });

  it("达到下一轮压缩阈值，仅压缩新增区间，不重新提交已摘要前缀", async () => {
    const params = fixture();
    params.messages[1].content = "旧历史的唯一标记";
    await compactContext(params);
    params.summarize.mockClear();
    params.messages.push(...longChat());
    await compactContext(params);
    expect(params.summarize).toHaveBeenCalledTimes(2);
    for (const [chunk] of params.summarize.mock.calls) {
      expect(chunk).not.toContain("旧历史的唯一标记");
      expect(chunk).toContain("先前摘要：\n摘要");
    }
    await compactContext(params);
    expect(params.summarize).toHaveBeenCalledTimes(2);
  });

  it("回退、清除、并发取消和中断结果一律不发布", async () => {
    for (const mode of ["abort", "clear", "fallback", "empty", "throw"] as const) {
      const params = fixture();
      const controller = new AbortController();
      const interrupted = compactContext({
        ...params, signal: controller.signal, fallbackOnSummaryError: mode === "fallback",
        summarize: async () => {
          if (mode === "abort") controller.abort();
          if (mode === "clear") params.summaryScope.cache.clear();
          if (mode === "fallback" || mode === "throw") throw new Error("no");
          return mode === "empty" ? " " : "不可复用";
        }
      });
      if (mode === "fallback" || mode === "clear") await interrupted;
      else await expect(interrupted).rejects.toThrow();
      await compactContext(params);
      expect(params.summarize, mode).toHaveBeenCalledTimes(2);
      controller.abort();
      await expect(compactContext({ ...params, signal: controller.signal })).rejects.toThrow();
    }
  });

  it("缓存有限，淘汰最久未使用项，过期或清理后不可访问，旧回调不可重新填充", () => {
    vi.useFakeTimers();
    try {
      const cache = new ContextSummaryCache(2, 500);
      const data = { end: 1, summary: "ok", prefixHash: "hash" };
      const a = cache.forHistory(["a"]), b = cache.forHistory(["b"]), c = cache.forHistory(["c"]);
      a.publish(data); b.publish(data); a.read(); c.publish(data);
      expect(a.read()).toEqual(data); expect(b.read()).toBeUndefined();
      vi.advanceTimersByTime(501);
      expect(c.read()).toBeUndefined();
      a.publish(data);
      cache.clear();
      a.publish(data);
      expect(cache.forHistory(["a"]).read()).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
});
