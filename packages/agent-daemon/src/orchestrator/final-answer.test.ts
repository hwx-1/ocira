import { describe, expect, it } from "vitest";
import { composeFinalAnswer, sanitizeFinalAnswer, type FinalAnswerNode } from "./final-answer.js";

const node = (patch: Partial<FinalAnswerNode> & { id: string; status: string }): FinalAnswerNode => ({
  dependsOn: [],
  ...patch
});

describe("最终答案清洗（对齐 Codex 呈现规范）", () => {
  it("剔除节点横幅、step 序号、事件类型与验证标记，只留干净 Markdown", () => {
    const raw = [
      "▶ [启动节点 step_1: 实现登录校验] 执行角色: 通用助手",
      "已确认 `src/auth.ts` 缺少表单校验。",
      "",
      "## 结论",
      "- 已新增邮箱格式校验",
      "🏁 [任务执行完毕]",
      "✅ [节点完成 step_1]",
      "dag.node_update",
      "[ephemeral.task_finished step_1]",
      "## 验证",
      "pnpm test 通过。[VERIFY_PASSED]"
    ].join("\n");
    const out = sanitizeFinalAnswer(raw);
    expect(out).toBe(
      [
        "已确认 `src/auth.ts` 缺少表单校验。",
        "",
        "## 结论",
        "- 已新增邮箱格式校验",
        "## 验证",
        "pnpm test 通过。"
      ].join("\n")
    );
    expect(out).not.toMatch(/step_1|dag\.node_update|VERIFY_|任务执行完毕/);
  });

  it("H1 降级为 H2，但代码块内容原样保留", () => {
    const raw = ["# 变更总结", "", "```md", "# 不要动我", "[VERIFY_PASSED]", "```", "", "见上。"].join("\n");
    const out = sanitizeFinalAnswer(raw);
    expect(out).toContain("## 变更总结");
    expect(out).toContain("# 不要动我");
    expect(out).toContain("[VERIFY_PASSED]"); // 代码块内不清洗
  });

  it("行首装饰 emoji 被去掉，正常句子不误伤", () => {
    expect(sanitizeFinalAnswer("✅ 已完成修改")).toBe("已完成修改");
    expect(sanitizeFinalAnswer("继续执行下面的命令：pnpm test")).toBe("继续执行下面的命令：pnpm test");
  });

  it("只有编排元信息时返回空串", () => {
    expect(sanitizeFinalAnswer("✅ [节点完成 step_1]\n🏁 [任务执行完毕]")).toBe("");
    expect(sanitizeFinalAnswer("")).toBe("");
  });

  it("剥离包装标题、空洞模板小节与客套收尾，同时保留实质风险与代码块", () => {
    const raw = [
      "## 最终回答",
      "",
      "`src/auth.ts` 通过 JWT 中间件校验请求头中的 Bearer Token。",
      "",
      "## 验证结果",
      "- 纯问答，未修改代码",
      "",
      "## 剩余风险",
      "- 无",
      "",
      "---",
      "如果你还需要我继续排查其他模块，随时告诉我！"
    ].join("\n");
    expect(sanitizeFinalAnswer(raw)).toBe("`src/auth.ts` 通过 JWT 中间件校验请求头中的 Bearer Token。");

    const withRealRisk = [
      "已更新 `src/auth.ts` 的校验规则。",
      "",
      "## 剩余风险",
      "- 旧版客户端若未升级会收到 401。",
      "",
      "**待办事项**：暂无"
    ].join("\n");
    expect(sanitizeFinalAnswer(withRealRisk)).toBe(
      ["已更新 `src/auth.ts` 的校验规则。", "", "## 剩余风险", "- 旧版客户端若未升级会收到 401。"].join("\n")
    );

    // 真正的简短答案与代码块内内容不得被误删
    expect(sanitizeFinalAnswer("无")).toBe("无");
    const fenced = ["结论如下：", "```md", "## 剩余风险", "无", "```"].join("\n");
    expect(sanitizeFinalAnswer(fenced)).toBe(fenced);
  });
});

describe("最终答案收口", () => {
  it("单专家节点：直接取最后一步正文，排除过程旁白", () => {
    const result = composeFinalAnswer([
      node({
        id: "step_1",
        status: "completed",
        deliverable: "## 结论\n已把默认值改为 true。",
        output: "我先看一下代码。\n## 结论\n已把默认值改为 true。"
      })
    ]);
    expect(result).toEqual({ finalAnswer: "## 结论\n已把默认值改为 true。", sourceNodeId: "step_1" });
  });

  it("多节点：只收口一份答案，不拼接全部节点输出", () => {
    const result = composeFinalAnswer([
      node({ id: "step_1", status: "completed", deliverable: "A 模块已实现。", output: "过程 A" }),
      node({ id: "step_2", status: "completed", dependsOn: ["step_1"], deliverable: "B 模块已实现。" })
    ]);
    expect(result.finalAnswer).toBe("B 模块已实现。");
    expect(result.finalAnswer).not.toContain("A 模块");
    expect(result.sourceNodeId).toBe("step_2");
  });

  it("验证节点不当作最终答案，回退到实现节点", () => {
    const result = composeFinalAnswer([
      node({ id: "step_1", status: "completed", deliverable: "实现完成，改动 2 个文件。" }),
      node({
        id: "step_2",
        status: "completed",
        dependsOn: ["step_1"],
        isVerificationStep: true,
        deliverable: "类型检查与单测通过。[VERIFY_PASSED]"
      })
    ]);
    expect(result.finalAnswer).toBe("实现完成，改动 2 个文件。");
  });

  it("等待用户输入时收口到问题清单", () => {
    const result = composeFinalAnswer([
      node({
        id: "step_1",
        status: "completed",
        requestedUserInput: true,
        askedQuestionsText: "Q1: 是否保留旧字段？",
        deliverable: "我需要先确认一个问题。"
      })
    ]);
    expect(result.finalAnswer).toBe("Q1: 是否保留旧字段？");
  });

  it("没有 deliverable 时回退到清洗后的节点输出", () => {
    const result = composeFinalAnswer([
      node({ id: "step_1", status: "completed", output: "✅ [节点完成 step_1]\n实际结论在正文里。" })
    ]);
    expect(result.finalAnswer).toBe("实际结论在正文里。");
  });

  it("失败节点不参与收口；全都失败时返回空串（由调用方给兜底文案）", () => {
    expect(composeFinalAnswer([node({ id: "step_1", status: "failed", output: "❌ [节点执行异常 step_1] boom" })])).toEqual({
      finalAnswer: ""
    });
  });
});
