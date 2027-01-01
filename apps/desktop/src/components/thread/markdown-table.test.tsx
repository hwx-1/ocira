import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";

describe("Markdown 表格排版", () => {
  const md = [
    "| 项 | 结论 | 证据 |",
    "| --- | --- | --- |",
    "| (1) 改动范围/无调试残留 | 通过 | `codex.css` 仅新增 18 行 |",
    "| (3) 滚动源确实被切断 | 静态通过，运行时未验证 | 见下 |"
  ].join("\n");

  it("按内容分配列宽并给出最小宽度，短列不会被压成一字一行", () => {
    const html = renderToStaticMarkup(<Markdown text={md} />);
    expect(html).toContain("table-fixed");
    const cols = html.match(/<col[ /][^>]*>/g) ?? [];
    expect(cols).toHaveLength(3);
    // 最宽的「证据」列不写死宽度，吃掉剩余空间；其余列按内容给足最小宽度
    expect(cols.filter((c) => c.includes("width:"))).toHaveLength(2);
    const fixed = cols
      .map((c) => Number(c.match(/width:(\d+)px/)?.[1]))
      .filter((n) => Number.isFinite(n) && n > 0);
    for (const w of fixed) expect(w).toBeGreaterThanOrEqual(110);

    const minWidth = Number(html.match(/min-width:(\d+)px/)?.[1]);
    expect(minWidth).toBeGreaterThanOrEqual(480);
    // 窄容器由外层横向滚动，而不是继续压缩列宽
    expect(html).toContain("overflow-x-auto");
  });

  it("单元格允许长代码串折行，不撑破固定列宽", () => {
    const html = renderToStaticMarkup(<Markdown text={md} />);
    expect(html).toContain("overflow-wrap:anywhere");
  });
});
