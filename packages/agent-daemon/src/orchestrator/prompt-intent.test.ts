import { describe, expect, it } from "vitest";

import { INTERACTIVE_CLARIFICATION_CONSTRAINT, buildNodeCompletionRequirement, isInteractiveClarificationPrompt, isDirectTask, resolveTurnIntent } from "./prompt-intent.js";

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

describe("轻量路由只接受单一、范围明确的请求", () => {
  it.each(["解释项目的组件结构", "What is the return type?", "修改 app.ts 中的按钮文案", "fix app.ts bug"])("%s", (prompt) => {
    expect(isDirectTask(prompt, resolveTurnIntent(prompt))).toBe(true);
  });
  it.each(["请处理两件事", "修改项目代码", "解释代码然后提交", "解释权限问题", "review and refactor app.ts", "修改项目 a.ts 和 b.ts", "修改项目全局配置", "生成测试并执行"])("不抢占复杂任务：%s", (prompt) => {
    expect(isDirectTask(prompt, resolveTurnIntent(prompt))).toBe(false);
  });
  it("编辑器改写模板的限制和示例不应覆盖实际编辑意图；保留要求只读的用户指令", () => {
    const rewrite = (input: string) => [
      "请在当前项目里直接修改文件：src/button.ts", "", "修改要求：", input, "",
      "下面是当前选中的第 2-4 行，作为改动范围的参考：", "", "示例：不修改代码", "", "执行约束：",
      "1. 直接编辑上面这个文件，不要新建副本或临时文件；",
      "2. 只做满足要求所必需的改动，不要顺带重构无关代码；"
    ].join("\n");
    const edit = rewrite("把按钮改成蓝色");
    expect(resolveTurnIntent(edit)).toBe("edit");
    expect(isDirectTask(edit, "edit")).toBe(true);
    expect(resolveTurnIntent(rewrite("只分析，不要修改代码"))).toBe("default");
  });
});

describe("按意图区分简洁完成要求（对齐 Codex）", () => {
  it("问答/分析回合不强制要求改动与验证模板，代码编辑回合简明交代改动与验证", () => {
    const qa = buildNodeCompletionRequirement("default");
    expect(qa).toContain("不要强行附加");
    expect(qa).toContain("结论先行");

    const edit = buildNodeCompletionRequirement("edit");
    expect(edit).toContain("实际改动与验证结果");
    expect(edit).toContain("不要填充空小节");
  });

  it("诊断定位与产出补丁/修复方案类请求不误判为强制改文件，真正要求修改代码时仍识别为 edit", () => {
    expect(resolveTurnIntent("任务目标：定位 dispatch 派活未写入任务板的链路断点，给出修复建议")).toBe("default");
    expect(resolveTurnIntent("核对群聊消息发送者头像字段在三层的真实提供情况并产出补丁方案")).toBe("default");
    expect(resolveTurnIntent("只读核查后端鉴权代码")).toBe("default");
    expect(resolveTurnIntent("先给修改方案，然后直接修复项目代码")).toBe("edit");
    expect(resolveTurnIntent("核对并按需修复 app.ts 项目代码")).toBe("edit");
  });
});
