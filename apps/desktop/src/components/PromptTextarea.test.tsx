import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PromptTextarea } from "./PromptTextarea";
import { taskPrediction } from "../lib/prompt-prediction";

function render(value: string, disabled = false) {
  return renderToStaticMarkup(
    <PromptTextarea prediction={taskPrediction(null)} placeholder="描述任务" value={value}
      aria-describedby="task-help" disabled={disabled} onChange={() => {}} onAccept={() => {}} />
  );
}

describe("inline suggestion and draft separation", () => {
  it("never puts a predicted suffix into the submitted textarea or a submit button", () => {
    const html = render("运行");
    expect(html).toMatch(/<textarea[^>]*>运行<\/textarea>/);
    expect(html).toContain("data-prompt-prediction");
    expect(html).toContain("测试与类型检查");
    expect(html).toContain('aria-describedby="task-help ');
    expect(html).toContain('aria-label="描述任务"');
    // Tab 提示徽章紧跟在预测文本后面（处于同一 data-prompt-prediction 容器内）
    expect(html).toMatch(/data-prompt-prediction[\s\S]*测试与类型检查[\s\S]*<button type="button"[^>]*>Tab<\/button>/);
  });
  it("restores the original placeholder and hint when disabled or unrelated", () => {
    for (const html of [render("", true), render("我的草稿"), render("@"), render("/")]) {
      expect(html).toContain('placeholder="描述任务"');
      expect(html).toContain('aria-describedby="task-help"');
      expect(html).not.toContain("data-prompt-prediction");
    }
  });
});
