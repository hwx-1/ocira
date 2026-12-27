import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { NodeStep } from "../../lib/workspace-types";
import { ActivityLog } from "./ActivityLog";

describe("ActivityLog 推理进度", () => {
  it.each([true, false])("展示当前状态，隐藏旧消息中的私人推理内容 (live=%s)", live => {
    const steps: NodeStep[] = [
      { kind: "thinking", text: "标题行\n细节正文标记XYZ。", startedAt: 1000, endedAt: live ? undefined : 3000 }
    ];
    const markup = renderToStaticMarkup(<ActivityLog steps={steps} live={live} mode="codex" />);
    expect(markup).toContain(live ? "正在推理" : "收到推理信号");
    expect(markup).not.toContain("标题行");
    expect(markup).not.toContain("细节正文标记XYZ");
  });
});
