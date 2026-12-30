import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StageFollowUpCard } from "./StageFollowUpCard";
import type { TurnFollowUp } from "@myagent/protocol-sdk";

const sample: TurnFollowUp = {
  stage: {
    title: "阶段 1：协议与后端编排已完成",
    completed: ["新增 TurnFollowUp 协议结构", "结算事件持久化 followUp"],
    remaining: "阶段 2：桌面端与网页端对话流展示",
    paused: true
  },
  question: "接下来希望先推进哪一步？",
  nextSteps: [
    { label: "继续实现桌面端 UI", prompt: "继续实现桌面端阶段摘要和下一步按钮", kind: "continue" },
    { label: "补充单元测试", prompt: "为阶段摘要解析补充单测", kind: "verify" }
  ]
};

describe("StageFollowUpCard", () => {
  it("renders stage completed summary, remaining hint, and interactive next steps on latest turn", () => {
    const html = renderToStaticMarkup(
      <StageFollowUpCard
        followUp={sample}
        turnStatus="completed"
        interactive
        onSend={() => undefined}
        onFill={() => undefined}
      />
    );
    expect(html).toContain("阶段完成 · 待确认下一步");
    expect(html).toContain("新增 TurnFollowUp 协议结构");
    expect(html).toContain("阶段 2：桌面端与网页端对话流展示");
    expect(html).toContain("接下来希望先推进哪一步？");
    expect(html).toContain("继续实现桌面端 UI");
    expect(html).toContain("填入输入框编辑");
  });

  it("reports a settled project turn without a pending checkpoint for skipped work", () => {
    const html = renderToStaticMarkup(<StageFollowUpCard
      followUp={{ ...sample, stage: { title: "本轮完成 1/2 个步骤", completed: ["检查样式"], remaining: "失败后已自动跳过「读取配置」" } }}
      turnStatus="failed" hasSkippedSteps interactive={false} />);
    expect(html).toContain("本轮已结束");
    expect(html).toContain("失败后已自动跳过");
    expect(html).not.toContain("当前阶段受阻");
    expect(html).not.toContain("后续阶段");
  });

  it("hides action buttons on historical turns while keeping the stage checkpoint recap", () => {
    const html = renderToStaticMarkup(
      <StageFollowUpCard
        followUp={sample}
        turnStatus="completed"
        interactive={false}
        onSend={() => undefined}
        onFill={() => undefined}
      />
    );
    expect(html).toContain("阶段 1：协议与后端编排已完成");
    expect(html).not.toContain("继续实现桌面端 UI");
    expect(html).not.toContain("填入输入框编辑");
  });
});
