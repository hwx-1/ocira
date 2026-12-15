import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { NodeStep } from "../../lib/workspace-types";
import { ActivityLog } from "./ActivityLog";

/**
 * 任务对话（codex 过程流）：思考过程必须实时铺出来，
 * 而不是等思考结束 / 整轮完成之后才在过程里回看。
 */
describe("ActivityLog 思考过程实时展示", () => {
  const streaming: NodeStep[] = [
    { kind: "thinking", text: "标题行\n细节正文标记XYZ。", startedAt: 1000 }
  ];
  const done: NodeStep[] = [
    { kind: "thinking", text: "标题行\n细节正文标记XYZ。", startedAt: 1000, endedAt: 3000 }
  ];

  it("正在流式生成的思考默认展开正文", () => {
    const markup = renderToStaticMarkup(<ActivityLog steps={streaming} live mode="codex" />);
    expect(markup).toContain("标题行");
    expect(markup).toContain("细节正文标记XYZ");
  });

  it("思考结束后正文收起为标题行，仍可手动展开", () => {
    const markup = renderToStaticMarkup(<ActivityLog steps={done} live={false} mode="codex" />);
    expect(markup).toContain("标题行");
    expect(markup).not.toContain("细节正文标记XYZ");
  });
});
