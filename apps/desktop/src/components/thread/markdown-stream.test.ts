import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown, __test as md } from "./Markdown";

describe("streamed Markdown", () => {
  it.each(["# ", "##\t", "# \t###", ">\n> ## "])("consumes partial block marker %j", text => {
    expect(md.parseBlocks(text)).not.toHaveLength(0);
  });

  it("preserves partial headings until the next frame forms a complete one", () => {
    expect(md.parseBlocks("前文\n## ").at(-1)).toEqual({ kind: "para", text: "## " });
    expect(md.parseBlocks("前文\n## 标题").at(-1)).toEqual({ kind: "heading", level: 2, text: "标题" });
  });
});


function html(frame: ReturnType<typeof md.streamMarkdown>) {
  return renderToStaticMarkup(createElement("div", {}, ...frame.content));
}

describe("incremental live formatting", () => {
  it.each([
    "# 标题\n\n段落 **强调**\n\n| A | B |\n| -- | --: |\n| x | y |",
    "- [x] 条目\n\n- [ ] 续项\n  > 引用\n  > # 标题\n\n结束",
    "示例\r\n\r\n```ts\r\nconst x = 1;\r\n\r\nconst y = 2;\r\n```\r\n\r\n~结尾",
    "开头\r\r> 引用中的\r>\r> 空白段落\r\r# 结尾",
    "一\n\n二\n\n```md\n## 暂未结束\n\n- 内容",
    "1. 续写\n\n2. 第二\n  - 子项\n\n----\n结束"
  ])("matches one-shot live formatting at every input prefix of %j", text => {
    let previous = null;
    for (let i = 1; i <= text.length; i++) {
      const chunk = text.slice(0, i);
      const frame = md.streamMarkdown(chunk, previous);
      expect(html(frame), `at ${JSON.stringify(chunk)}`).toBe(html(md.streamMarkdown(chunk, null)));
      previous = frame;
    }
  });

  it("reuses complete block DOM instructions and invalidates them when the draft is replaced", () => {
    const paragraphs = Array.from({ length: 300 }, (_, i) => `**段落 ${i}** ${"内容".repeat(20)}`).join("\n\n");
    const text = paragraphs + "\n\n正在输出\n还未结束";
    const previous = md.streamMarkdown(text, null);
    expect(previous.prefix).toHaveLength(300);
    const next = md.streamMarkdown(text + "……", previous);
    expect(next.prefix).toBe(previous.prefix);
    expect(next.content[0]).toBe(previous.content[0]);
    expect(next.content.at(-1)).not.toBe(previous.content.at(-1));
    const replacement = md.streamMarkdown("# 正式结果", next);
    expect(html(replacement)).toBe(html(md.streamMarkdown("# 正式结果", null)));
    expect(replacement.prefix).toHaveLength(0);
  });
});

it("keeps a live fence as selectable text and highlights on close or finalization", () => {
  const text = "```ts\nconst value = 42;";
  const live = html(md.streamMarkdown(text, null));
  expect(live).toContain("<code>const value = 42;</code>");
  expect(html(md.streamMarkdown(text + "\n```", null))).toContain("--syn-keyword");
  expect(renderToStaticMarkup(createElement(Markdown, { text }))).toContain("--syn-keyword");
});
