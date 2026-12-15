import { describe, expect, it, vi } from "vitest";
import { continueTextStream, publicTextStream, replaceTextStep } from "./text-continuation.js";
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

  it.each(["", "短", "<think>内部</think>短"])("重连覆盖仅影响当前步骤，可缩短或清空：%s", async (replacement) => {
    const stream = (async function* () {
      yield { type: "text-delta", textDelta: "前一步" };
      yield { type: "step-finish" };
      yield { type: "text-delta", textDelta: "短稿件<th" };
      yield { type: "text-delta", textDelta: "ink>未完成" };
      yield { type: "step-finish", replacement };
      yield { type: "text-delta", textDelta: "后一步" };
      yield { type: "finish", finishReason: "stop" };
    })();
    let answer = "";
    for await (const part of publicTextStream(stream)) {
      if (part.type === "text-delta") answer += part.textDelta;
      if (part.type === "step-finish") answer = replaceTextStep(answer, part);
    }
    expect(answer).toBe("前一步" + (replacement ? "短" : "") + "后一步");
  });
});
