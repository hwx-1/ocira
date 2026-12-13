import { describe, expect, it, vi } from "vitest";
import { continueTextStream } from "./text-continuation.js";
const stream = (text: string, finishReason: string) => (async function* () { yield { type: "text-delta", textDelta: text }; yield { type: "finish", finishReason }; })();
async function collect(iterator: AsyncIterable<unknown>) { const out = []; for await (const part of iterator) out.push(part); return out; }
describe("text-only continuation", () => {
  it("长度截断后保留原始回复并自动继续", async () => {
    const start = vi.fn().mockImplementationOnce(() => stream("第一段", "length")).mockImplementationOnce(() => stream("第二段", "stop"));
    const parts = await collect(continueTextStream([{ role: "user", content: "问题" }], start));
    expect(parts.filter((p: any) => p.type === "text-delta")).toHaveLength(2);
    expect(start.mock.calls[1][0]).toContainEqual({ role: "assistant", content: "第一段" });
  });
  it("续写多次仍截断时报告未完成", async () => {
    const start = vi.fn(() => stream("部分", "length"));
    await expect(collect(continueTextStream([], start, undefined, 1))).rejects.toThrow(/未能完成/);
    expect(start).toHaveBeenCalledTimes(2);
  });
  it("无结束信号、内容过滤不当成成功", async () => {
    await expect(collect(continueTextStream([], () => (async function* () { yield { type: "text-delta", textDelta: "中断" }; })()))).rejects.toThrow(/没有完成信号/);
    await expect(collect(continueTextStream([], () => stream("部分", "content-filter")))).rejects.toThrow(/过滤/);
  });
});
