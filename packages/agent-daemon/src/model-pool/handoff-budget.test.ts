import { describe, expect, it } from "vitest";
import type { CoreMessage } from "ai";
import { budgetGroupHandoff, handoffWindow, HandoffBudgetError } from "../context/handoff-budget.js";
import { estimateContextTokens } from "../context/compaction.js";

const core = '<ocira-group-handoff>{"group":"g","version":27,"contract":"use HTTP 201"}</ocira-group-handoff>';
const question: CoreMessage = { role: "user", content: "现在轮到谁？" };
const history: CoreMessage[] = Array.from({ length: 20 }, (_, index) => ({
  role: index % 2 ? "assistant" : "user", content: String(index) + "记录".repeat(60)
}));

describe("独立的多模型交接预算", () => {
  it("按各模型窗口只附加完整的历史轮次，保留同一版核心与全部续写内容", () => {
    const tail: CoreMessage[] = [question, { role: "assistant", content: "写到这里" }, { role: "user", content: "继续" }];
    const messages = [...history, ...tail];
    const before = JSON.stringify(messages);
    const outputs = [1024, 2048, 8192, 128000].map(window => {
      const output = budgetGroupHandoff({ core, historyLength: history.length }, { window }, "身份", messages, []);
      expect(output.system).toContain(core);
      expect(output.messages.slice(-tail.length)).toEqual(tail);
      expect(output.messages).toEqual(messages.slice(output.omitted));
      expect(output.omitted % 2).toBe(0);
      expect(estimateContextTokens([output.system, [], output.messages])).toBeLessThan(window * 0.8);
      return output;
    });
    expect(outputs[0].omitted).toBeGreaterThan(outputs[1].omitted);
    expect(outputs[0].system).toMatch(/未全部载入/);
    expect(outputs[2].omitted).toBe(0);
    expect(outputs[3].messages).toBe(messages);
    expect(JSON.stringify(messages)).toBe(before);
  });

  it("长短模型只在附录上有差异；不可裁剪 JSON、拼半条证据或覆盖当前请求", () => {
    const details = ["大段分支说明".repeat(300), "已有验收记录：通过"];
    const small = budgetGroupHandoff({ core, details }, { window: 1024 }, "role", [question], []);
    const large = budgetGroupHandoff({ core, details }, { window: 20000 }, "role", [question], []);
    expect(small.system).toBe(["role", core, details[1]].join("\n\n"));
    expect(large.system).toBe(["role", core, ...details].join("\n\n"));
    expect(large.includedDetails).toBe(2);
    expect(small.includedDetails).toBe(1);
    expect(small.messages).toEqual([question]);
  });

  it("正文、工具和协议上限均计入准入；过小窗口拒绝而不是删去约定", () => {
    const invoke = (pin = core, message: CoreMessage = question, tools: unknown = []) =>
      budgetGroupHandoff({ core: pin }, { window: 1024 }, "角色", [message], tools);
    expect(() => invoke(core.repeat(100))).toThrow(HandoffBudgetError);
    expect(() => invoke(core, { role: "user", content: "新".repeat(1200) })).toThrow(/未截断/);
    expect(() => invoke(core, question, [{ parameters: "工".repeat(1000) }])).toThrow(HandoffBudgetError);
    expect(() => budgetGroupHandoff({ core }, { window: 100000, maxSystemChars: 10 }, "r", [question], [])).toThrow(HandoffBudgetError);
    expect(() => budgetGroupHandoff({ core }, { window: 100000, maxPromptBytes: 10 }, "r", [question], [])).toThrow(HandoffBudgetError);
    for (const missing of [undefined, NaN, 0, -1, Infinity]) expect(handoffWindow(missing)).toBe(8192);
  });

  it("历史边界不能吞掉当前输入、混入工具回执或丢弃 CLI 工具记录", () => {
    const tool: CoreMessage = { role: "tool", content: [{ type: "tool-result", toolCallId: "t", toolName: "read", result: "结果".repeat(1000) }] };
    for (const historyLength of [1, -1, 0.5, NaN]) {
      expect(() => budgetGroupHandoff({ core, historyLength }, {}, "", [question], [])).toThrow(/历史边界/);
    }
    expect(() => budgetGroupHandoff({ core, historyLength: 1 }, {}, "", [tool, question], [])).toThrow(/公开文本/);
    expect(() => budgetGroupHandoff({ core }, { window: 1024, opaqueCli: true }, "", [question, tool], [])).toThrow(HandoffBudgetError);
    expect(budgetGroupHandoff({ core }, { window: 1024 }, "", [question, tool], []).messages).toEqual([question, tool]);
  });

  it("模型上下文大也要遵守消息数量上限；禁用伪造的角色层级", () => {
    const messages = Array.from({ length: 2401 }, (_, i): CoreMessage => ({ role: i % 2 ? "assistant" : "user", content: "hi" }));
    const result = budgetGroupHandoff({ core, historyLength: messages.length - 1 }, { window: 1_000_000 }, "r", messages, []);
    expect(result.messages.length).toBeLessThan(1800);
    expect(result.messages[0].role).toBe("user");
    expect(result.omitted).toBeGreaterThan(0);
  });

  it("工具续轮允许 SDK 包装的历史文字，工具调用、图片和推理不能变成可裁剪的公开历史", () => {
    const text = { type: "text", text: "群聊" };
    const pack = (message: { role: string; content: unknown; toolCallId?: string }) =>
      budgetGroupHandoff({ core, historyLength: 2 }, {}, "", [
        { role: "user", content: [text] }, message, question,
        { role: "tool", content: [{ type: "tool-result", toolName: "browser_fetch", result: "正文" }] }
      ], []);
    expect(pack({ role: "assistant", content: [text, text] }).messages).toHaveLength(4);
    for (const type of ["reasoning", "image", "tool-call", "tool-result"]) {
      expect(() => pack({ role: "assistant", content: [text, { type }] })).toThrow(/公开文本/);
    }
    expect(() => pack({ role: "assistant", content: [text], toolCallId: "call" })).toThrow(/公开文本/);
  });
});
