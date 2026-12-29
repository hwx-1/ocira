import { describe, expect, it } from "vitest";
import {
  extractTurnFollowUpBlock,
  stripTurnFollowUpBlock,
  TurnFollowUpSchema,
  UserAskSchema
} from "./task-input.js";

describe("TurnFollowUp extraction and schemas", () => {
  it("extracts structured stage summary and next-step prompts while stripping the hidden block", () => {
    const raw = [
      "## 协议与后端调整",
      "已新增 `TurnFollowUp` 结构并接入结算事件。",
      "",
      "<!-- ocira:next",
      JSON.stringify({
        stage: {
          title: "阶段 1：协议与后端编排已完成",
          completed: ["扩展 protocol-sdk 事件字段", "接入 daemon 结算回放"],
          remaining: "阶段 2：桌面端与网页端 UI 渲染",
          paused: true
        },
        question: "接下来希望先推进哪一步？",
        nextSteps: [
          {
            label: "继续实现桌面端 UI",
            prompt: "继续下一阶段：在桌面端 TaskThread 中渲染阶段卡片和下一步按钮",
            kind: "continue"
          },
          {
            label: "补充单元测试",
            prompt: "为协议解析和 daemon 结算补充边界测试",
            kind: "verify"
          }
        ]
      }),
      "-->"
    ].join("\n");

    const { text, followUp } = extractTurnFollowUpBlock(raw);
    expect(text).toBe("## 协议与后端调整\n已新增 `TurnFollowUp` 结构并接入结算事件。");
    expect(followUp).toBeDefined();
    expect(TurnFollowUpSchema.safeParse(followUp).success).toBe(true);
    expect(followUp?.stage?.paused).toBe(true);
    expect(followUp?.stage?.completed).toHaveLength(2);
    expect(followUp?.nextSteps).toHaveLength(2);
    expect(followUp?.nextSteps[0].kind).toBe("continue");
  });

  it("ignores ocira:next blocks inside fenced code blocks", () => {
    const raw = [
      "示例格式：",
      "```html",
      "<!-- ocira:next",
      "{\"nextSteps\":[{\"label\":\"Demo\",\"prompt\":\"Demo\"}]}",
      "-->",
      "```"
    ].join("\n");

    const { text, followUp } = extractTurnFollowUpBlock(raw);
    expect(text).toBe(raw);
    expect(followUp).toBeUndefined();
  });

  it("hides incomplete streaming blocks without flashing raw JSON", () => {
    const partial = "已完成第一阶段。\n\n<!-- ocira:next\n{\"stage\":{\"title\":\"阶段1\"";
    expect(stripTurnFollowUpBlock(partial, true)).toBe("已完成第一阶段。");
    expect(stripTurnFollowUpBlock("已完成。\n<!-- ocira", true)).toBe("已完成。");
  });

  it("accepts completed and remaining stage fields on UserAskSchema", () => {
    const parsed = UserAskSchema.safeParse({
      summary: "已完成协议层改造",
      completed: ["新增 TurnFollowUpSchema"],
      remaining: "继续落地桌面端与网页端",
      questions: [
        {
          question: "下一阶段希望先做哪一端？",
          options: ["先做桌面端", "先做网页端"],
          recommendation: "建议先做桌面端主链路"
        }
      ]
    });
    expect(parsed.success).toBe(true);
  });
});
