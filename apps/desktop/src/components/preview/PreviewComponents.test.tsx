import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { Markdown } from "../thread/Markdown";
import { DocumentCards } from "../thread/DocumentCards";
import { GeneratedAssetCards } from "../thread/GeneratedAssetCards";
import { MarkdownDocumentView } from "./MarkdownDocumentView";
import { HighlightedSourceView } from "./HighlightedSourceView";
import { PreviewPane } from "./PreviewPane";
import { UnifiedPreviewBody } from "./UnifiedPreviewBody";
import { usePreviewStore } from "../../store/preview";
import { useShell } from "../../store/shell";

describe("预览 UI 组件集成渲染", () => {
  const initialPreview = usePreviewStore.getState();
  const initialShell = useShell.getState();
  afterEach(() => {
    usePreviewStore.setState(initialPreview, true);
    useShell.setState(initialShell, true);
  });

  it("源码预览的行号和正文随同一个代码字号缩放", () => {
    const html = renderToStaticMarkup(<HighlightedSourceView source={"one\ntwo"} />);
    expect(html).toContain('aria-hidden="true" data-code-text=""');
    expect(html).not.toMatch(/text-\[\d+px\]/);
    expect(html).toContain("<div>1</div><div>2</div>");
  });

  it("Markdown 支持图片、Callout 提示块、标题锚点以及 HTML/Mermaid 代码块预览切换", () => {
    const md = [
      "## 系统架构",
      "",
      "> [!TIP]",
      "> 点击右上角可切换预览模式。",
      "",
      "![预览截图](https://example.com/demo.png)",
      "",
      "```html",
      "<div class=\"hero\">Hello Prototype</div>",
      "```",
      "",
      "```mermaid",
      "flowchart LR",
      "  A[需求] --> B[原型]",
      "```"
    ].join("\n");

    const html = renderToStaticMarkup(<Markdown text={md} />);
    expect(html).toContain('id="系统架构"');
    expect(html).toContain("提示");
    expect(html).toContain('<img src="https://example.com/demo.png" alt="预览截图"');
    // HTML 代码块提供「代码 / 预览 / 右侧预览」控件
    expect(html).toContain("代码");
    expect(html).toContain("预览");
    expect(html).toContain("右侧预览");
    // Mermaid 闭合代码块默认已离线渲染为安全 SVG data URL 图片
    expect(html).toContain("data:image/svg+xml;base64,");
  });

  it("MarkdownDocumentView 渲染目录大纲与字数统计", () => {
    const doc = "# 架构说明\n\n## 背景目标\n\n正文内容。\n\n## 核心模块\n\n更多说明。";
    const html = renderToStaticMarkup(<MarkdownDocumentView content={doc} showToc />);
    expect(html).toContain("目录大纲");
    expect(html).toContain("背景目标");
    expect(html).toContain("核心模块");
    expect(html).toContain("3 个章节");
  });

  it("UnifiedPreviewBody 对 HTML 使用严格隔离沙箱（禁止 allow-same-origin），对 SVG 使用 <img> 渲染", () => {
    const htmlOut = renderToStaticMarkup(
      <UnifiedPreviewBody kind="html" content="<h1>Demo</h1><script>console.log(1)</script>" title="原型" />
    );
    expect(htmlOut).toContain('sandbox="allow-scripts allow-forms allow-modals"');
    expect(htmlOut).not.toContain("allow-same-origin");

    const svgOut = renderToStaticMarkup(
      <UnifiedPreviewBody
        kind="svg"
        content='<svg viewBox="0 0 20 20"><script>alert(1)</script><circle cx="10" cy="10" r="8"/></svg>'
        title="图标"
      />
    );
    expect(svgOut).toContain('<img src="data:image/svg+xml;base64,');
    expect(svgOut).not.toContain("<script>");
    expect(svgOut).not.toContain('cx="10"');
  });

  it("DocumentCards 为 Markdown 与 HTML 原型展示可预览入口", () => {
    const html = renderToStaticMarkup(
      <DocumentCards
        files={[
          { id: "a1", name: "产品方案.md", kind: "artifact", size: 1200 },
          { id: "a2", name: "登录页.html", kind: "artifact", size: 3400 },
          { id: "a3", name: "报表.pdf", kind: "artifact", size: 5000 }
        ]}
      />
    );
    expect(html).toContain('title="预览 产品方案.md"');
    expect(html).toContain('title="预览 登录页.html"');
    expect(html).toContain('title="下载 报表.pdf"');
  });

  it("GeneratedAssetCards 为工作区 Markdown / HTML 素材提供内置「预览」按钮", () => {
    const html = renderToStaticMarkup(
      <GeneratedAssetCards
        projectPath="/repo"
        assets={[
          { path: "docs/spec.md", name: "spec.md", detail: "Markdown 文档，2.4 KB", kind: "text", bytes: 2400 },
          { path: "prototypes/landing.html", name: "landing.html", detail: "HTML，4.1 KB", kind: "text", bytes: 4100 }
        ]}
      />
    );
    expect(html).toContain("在内置预览画布中直接浏览");
    expect(html).toContain("spec.md");
    expect(html).toContain("landing.html");
  });

  it("PreviewPane 在空态与激活 HTML 原型态下分别正确渲染工具栏与视口切换", () => {
    const emptyHtml = renderToStaticMarkup(<PreviewPane visible connected projectPath="/repo" />);
    expect(emptyHtml).toContain("文档与原型预览画布");

    const activeHtml = renderToStaticMarkup(
      <PreviewPane
        visible
        connected
        projectPath="/repo"
        initialSnapshot={{
          activeId: "p1",
          items: [
            {
              id: "p1",
              title: "交互原型.html",
              kind: "html",
              content: "<div>Hello</div>",
              source: "codeblock",
              updatedAt: Date.now()
            }
          ]
        }}
      />
    );
    expect(activeHtml).toContain("交互原型.html");
    expect(activeHtml).toContain("网页原型");
    expect(activeHtml).toContain("分屏");
    expect(activeHtml).toContain("批注");
    expect(activeHtml).toContain("存到项目");
    expect(activeHtml).toContain('sandbox="allow-scripts allow-forms allow-modals"');
  });
});
