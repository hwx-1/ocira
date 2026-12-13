import { describe, expect, it, vi } from "vitest";
import { compactContext, estimateContextTokens, type ContextMessage } from "./context-compaction.js";
const older = "此前工具的输出：" + "text ".repeat(800);
const original: ContextMessage[] = [
  { role: "user", content: "原始任务：修改代码并验证，不要重复发送通知" },
  { role: "assistant", content: [{ type: "tool-call", toolCallId: "send-1", toolName: "notify", args: { recipient: "A" } }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "send-1", toolName: "notify", result: { ok: true } }] },
  { role: "assistant", content: older },
  { role: "user", content: "继续" },
  { role: "assistant", content: "已完成步骤 A" },
  { role: "user", content: "继续步骤 B" }
];
describe("80% 上下文管理", () => {
  it("未达 80% 不压缩；真实上次输入达到阈值时压缩", async () => {
    const summarize = vi.fn(async () => "完成 A，下一步 B，未经确认不要重复通知。");
    const under = await compactContext({ system: "system", messages: original, contextWindow: 20_000, lastInputTokens: 15_999, summarize });
    expect(under.compacted).toBe(false); expect(summarize).not.toHaveBeenCalled();
    const over = await compactContext({ system: "system", messages: original, contextWindow: 20_000, lastInputTokens: 16_000, summarize });
    expect(over.compacted).toBe(true); expect(summarize).toHaveBeenCalled();
    expect(over.messages[0]).toEqual(original[0]); expect(over.messages.at(-1)).toEqual(original.at(-1));
    expect(JSON.stringify(over.messages)).toContain("send-1"); expect(JSON.stringify(over.messages)).toContain("notify");
    expect(original[3].content).toBe(older);
  });
  it("无实际用量时使用预估；没有模型窗口时不虚称已触发", async () => {
    const summarize = vi.fn(async () => "摘要");
    const estimate = estimateContextTokens(["system", undefined, original]);
    const result = await compactContext({ system: "system", messages: original, contextWindow: Math.ceil(estimate / 0.79), summarize });
    expect(result.compacted).toBe(false);
    expect((await compactContext({ system: "system", messages: original, summarize })).compacted).toBe(false);
  });
  it("工具调用结果缺失、摘要失败时保留原上下文并报错，不重放工具", async () => {
    const bad = [original[0], original[1], ...original.slice(3)]; const before = JSON.stringify(bad);
    await expect(compactContext({ system: "", messages: bad, contextWindow: 10_000, lastInputTokens: 8000, summarize: async () => "摘要" })).rejects.toThrow(/未配对/);
    expect(JSON.stringify(bad)).toBe(before);
    await expect(compactContext({ system: "", messages: original, contextWindow: 10_000, lastInputTokens: 8000, summarize: async () => { throw new Error("断线"); } })).rejects.toThrow(/断线/);
    expect(original[3].content).toBe(older);
  });
  it("后续再次压缩时保留先前工具流水账", async () => {
    const summarize = async () => "已做 A，待做 B";
    const first = await compactContext({ system: "", messages: original, contextWindow: 20_000, lastInputTokens: 16000, summarize });
    const extended = [...first.messages, { role: "assistant", content: older }, { role: "user", content: "1" }, { role: "assistant", content: "2" }, { role: "user", content: "3" }];
    const second = await compactContext({ system: "", messages: extended, contextWindow: 20_000, lastInputTokens: 16000, summarize });
    expect(JSON.stringify(second.messages)).toContain("send-1");
  });
  it("保留历史图片而不把 base64 直接塞入摘要", async () => {
    const image = { role: "user", content: [{ type: "text", text: "截图" }, { type: "image", image: "data:image/png;base64," + "A".repeat(5000) }] };
    const messages = [original[0], image, ...original.slice(1)];
    const summarize = vi.fn(async (_input: string) => "历史涉及截图，已保留原始附件");
    const result = await compactContext({ system: "", messages, contextWindow: 20_000, lastInputTokens: 16000, summarize });
    expect(result.messages).toContainEqual(image);
    expect(summarize.mock.calls[0][0]).not.toContain("A".repeat(100));
  });
  it("相同工具 ID 在不同已完成轮次出现时均保留流水", async () => {
    const pair = original.slice(1, 3);
    const messages = [original[0], ...pair, ...pair, ...original.slice(3)];
    const result = await compactContext({ system: "", messages, contextWindow: 20_000, lastInputTokens: 16000, summarize: async () => "摘要" });
    expect((JSON.stringify(result.messages).match(/send-1/g) ?? []).length).toBe(2);
  });

});
