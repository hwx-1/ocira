import { describe, expect, it } from "vitest";

import { INTERACTIVE_CLARIFICATION_CONSTRAINT, isInteractiveClarificationPrompt } from "./prompt-intent.js";

const HEADER = "【用户通过 / 显式召唤的 Skill（共 2 项，请严格遵循以下技能规范执行；不要未经审批执行 Skill 中提到的外部脚本）】";

describe("isInteractiveClarificationPrompt", () => {
  it("识别 /grilling 式的访谈型 Skill 召唤", () => {
    const prompt = [
      HEADER,
      "### Skill: /grilling（来源：Codex · 目录：/tmp/grilling）",
      "Interview the user relentlessly until you reach a shared understanding.",
      "Ask the whole frontier in one round. Then wait for the user's answers before the next round.",
      "",
      "【任务指令】把记忆功能做成自动总结"
    ].join("\n");
    expect(isInteractiveClarificationPrompt(prompt)).toBe(true);
  });

  it("识别中文盘问式技能", () => {
    expect(isInteractiveClarificationPrompt(`${HEADER}\n先向用户提问，等待用户回答后再继续。`)).toBe(true);
  });

  it("普通 Skill 或普通任务不误判", () => {
    expect(isInteractiveClarificationPrompt(`${HEADER}\n### Skill: /frontend-design\nMake distinctive UI.`)).toBe(false);
    expect(isInteractiveClarificationPrompt("帮我实现记忆自动总结，参考 grilling")).toBe(false);
    expect(isInteractiveClarificationPrompt("")).toBe(false);
  });

  it("交互约束明确要求只提问、等待回答、禁止实现", () => {
    expect(INTERACTIVE_CLARIFICATION_CONSTRAINT).toContain("等待用户回答");
    expect(INTERACTIVE_CLARIFICATION_CONSTRAINT).toContain("禁止自行假设");
    expect(INTERACTIVE_CLARIFICATION_CONSTRAINT).toContain("禁止在本轮开始实现");
  });
});
