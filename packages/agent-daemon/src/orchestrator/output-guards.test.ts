import { describe, expect, it } from "vitest";

import {
  assessNodeOutput,
  buildToolTranscript,
  describeNodeOutputProblem,
  isIntroOnlyOutput
} from "./output-guards.js";

describe("assessNodeOutput", () => {
  it("把只有开场白的产出判为未完成", () => {
    expect(assessNodeOutput("I'll start by exploring the project structure.")).toEqual({
      ok: false,
      problem: "intro-only"
    });
    expect(assessNodeOutput("我先看一下现有实现。")).toEqual({ ok: false, problem: "intro-only" });
  });

  it("步数耗尽（finishReason=tool-calls）时绝不判成功", () => {
    // 事故现场：模型跑完 20 次工具调用，最后一步仍在调工具，文本只有一句开场白。
    expect(
      assessNodeOutput("Let me look at the project structure and key memory files.", {
        finishReason: "tool-calls"
      })
    ).toEqual({ ok: false, problem: "step-limit" });
    expect(assessNodeOutput("", { finishReason: "tool-calls" })).toEqual({
      ok: false,
      problem: "step-limit"
    });
  });

  it("空产出与被长度截断都判未完成", () => {
    expect(assessNodeOutput("   ")).toEqual({ ok: false, problem: "empty" });
    expect(assessNodeOutput("完整结论写到这里但被截断", { finishReason: "length" })).toEqual({
      ok: false,
      problem: "length"
    });
  });

  it("正常的最终交付物判成功", () => {
    const report =
      "已完成调研并给出方案：\n1. 记忆写入改为对话结束后自动抽取；\n2. 保留手动编辑入口；\n3. 去重策略使用 embedding 相似度阈值。";
    expect(assessNodeOutput(report)).toEqual({ ok: true });
    expect(assessNodeOutput(report, { finishReason: "stop" })).toEqual({ ok: true });
  });

  it("对开场白的判定仍与旧 helper 一致", () => {
    expect(isIntroOnlyOutput("Let me check the repository status first.")).toBe(true);
    expect(isIntroOnlyOutput("已修复滚动逻辑：切换会话时强制滚动到底部，并通过构建与回归测试。")).toBe(false);
  });

  it("失败原因是可读的中文说明", () => {
    expect(describeNodeOutputProblem("step-limit")).toContain("工具调用步数上限");
    expect(describeNodeOutputProblem("empty")).toContain("没有返回任何内容");
  });
});

describe("buildToolTranscript", () => {
  it("按时间顺序拼接并保留最近记录", () => {
    const transcript = buildToolTranscript(
      [
        { toolName: "fs.readFile", output: `{"content":"A"}` },
        { toolName: "browser.fetch", output: `{"content":"B"}` }
      ],
      { maxEntryChars: 100, maxTotalChars: 1_000 }
    );
    expect(transcript.indexOf("fs.readFile")).toBeLessThan(transcript.indexOf("browser.fetch"));
    expect(transcript).toContain('"A"');
    expect(transcript).toContain('"B"');
  });

  it("超长记录被截断，总预算生效", () => {
    const transcript = buildToolTranscript(
      [
        { toolName: "a", output: "x".repeat(500) },
        { toolName: "b", output: "y".repeat(500) }
      ],
      { maxEntryChars: 50, maxTotalChars: 400 }
    );
    expect(transcript).toContain("已截断");
    expect(transcript.length).toBeLessThanOrEqual(400 + 200);
  });
});
