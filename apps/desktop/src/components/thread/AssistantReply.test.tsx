import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AssistantReply } from "./AssistantReply";

describe("assistant reply", () => {
  it("renders a final Markdown result separately from artifacts and actions", () => {
    const html = renderToStaticMarkup(<AssistantReply body="**验证完成**" state="final" label="最终回复"
      copyText="验证完成" actions={<button>下一步</button>}>
      <button>查看产物</button>
    </AssistantReply>);
    expect(html).toContain('data-assistant-reply="final"');
    expect(html).toMatch(/<strong[^>]*>验证完成<\/strong>/);
    expect(html).toContain("查看产物");
    expect(html).toContain("下一步");
  });

  it("renders bare code as a complete code block once the stream ends", () => {
    const body = '{ "value": 5 }';
    const stream = renderToStaticMarkup(<AssistantReply body={body} state="streaming" />);
    const final = renderToStaticMarkup(<AssistantReply body={body} state="final" />);
    expect(stream).not.toContain("<pre");
    expect(final).toContain("<pre");
    expect(final).toContain("json");
    expect(final).toContain("value");
  });

  it("renders a final answer as bare Markdown while keeping the accessible name", () => {
    const html = renderToStaticMarkup(<AssistantReply body={"## 结论\n\n- 已完成"} state="final"
      ariaLabel="最终回复" copyText={"## 结论\n\n- 已完成"} />);
    // 无「最终回复」装饰标签，正文直接呈现
    expect(html).not.toContain("最终回复</div>");
    expect(html).toContain('aria-label="最终回复"');
    expect(html).toMatch(/<li[^>]*>已完成<\/li>/);
  });

  it("does not show an empty placeholder or offer a copy control mid-stream", () => {
    expect(renderToStaticMarkup(<AssistantReply body="" state="streaming" />)).toBe("");
    const html = renderToStaticMarkup(<AssistantReply body="正在输出" state="streaming" copyText="正在输出" codeCursor />);
    expect(html).toContain('data-assistant-reply="streaming"');
    expect(html).not.toContain("<button");
  });
});
