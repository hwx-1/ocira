import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkingIndicator } from "./ThreadPrimitives";

afterEach(() => {
  vi.useRealTimers();
});

/** 底部实时状态行：步骤展开 / 收起入口必须紧跟耗时，而不是被推到行尾最右侧 */
describe("WorkingIndicator 步骤入口位置", () => {
  it("耗时 → 查看步骤 顺序相邻，且不使用 ml-auto 推到行尾", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const markup = renderToStaticMarkup(
      <WorkingIndicator label="正在思考" startedAt={4_000} steps={{ open: false, onToggle: () => {} }} />
    );

    expect(markup).toContain("正在思考");
    expect(markup).toContain("6s");
    expect(markup).toContain("查看步骤");
    expect(markup.indexOf("正在思考")).toBeLessThan(markup.indexOf("6s"));
    expect(markup.indexOf("6s")).toBeLessThan(markup.indexOf("查看步骤"));
    expect(markup).not.toContain("ml-auto");
  });

  it("展开态文案随状态切换", () => {
    const open = renderToStaticMarkup(
      <WorkingIndicator label="正在思考" steps={{ open: true, onToggle: () => {} }} />
    );
    expect(open).toContain("收起步骤");
    expect(open).not.toContain("ml-auto");
  });
});
