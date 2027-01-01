import { afterEach, describe, expect, it, vi } from "vitest";
import { artifactPreviewMode } from "./document-attachments";
import { renderMermaidSvg } from "./mermaid-render";
import {
  detectCodeBlockPreviewKind,
  detectFilePreviewKind,
  extractMarkdownHeadings,
  parseDelimitedTable
} from "./preview-types";
import {
  buildHtmlSandboxDoc,
  buildSvgDataUrl,
  inlineLocalHtmlAssets,
  parsePreviewBridgeMessage,
  PREVIEW_BRIDGE_CHANNEL,
  resolveRelativeWorkspacePath
} from "./prototype-sandbox";
import { usePreviewStore } from "../store/preview";
import { useShell } from "../store/shell";

describe("预览格式识别与解析", () => {
  it("识别工作区可预览文档与原型格式，包含 .markdown / .htm / .mmd / .csv / .tsv", () => {
    expect(detectFilePreviewKind("/repo/docs/PRD.md")).toBe("markdown");
    expect(detectFilePreviewKind("/repo/docs/guide.MARKDOWN")).toBe("markdown");
    expect(detectFilePreviewKind("/repo/demo/index.html")).toBe("html");
    expect(detectFilePreviewKind("/repo/demo/page.htm")).toBe("html");
    expect(detectFilePreviewKind("/repo/assets/logo.svg")).toBe("svg");
    expect(detectFilePreviewKind("/repo/arch.mmd")).toBe("mermaid");
    expect(detectFilePreviewKind("/repo/data/metrics.csv")).toBe("table");
    expect(detectFilePreviewKind("/repo/data/metrics.tsv")).toBe("table");
    expect(detectFilePreviewKind("/repo/src/index.ts")).toBeNull();
  });

  it("artifactPreviewMode 同时覆盖会话交付文档与用户上传文本附件，并支持 HTML/Mermaid/表格", () => {
    expect(artifactPreviewMode({ kind: "artifact", name: "报告.md" })).toBe("markdown");
    expect(artifactPreviewMode({ kind: "artifact", name: "设计.markdown" })).toBe("markdown");
    expect(artifactPreviewMode({ kind: "document", name: "需求.md" })).toBe("markdown");
    expect(artifactPreviewMode({ kind: "artifact", name: "登录原型.html" })).toBe("html");
    expect(artifactPreviewMode({ kind: "artifact", name: "架构.mmd" })).toBe("mermaid");
    expect(artifactPreviewMode({ kind: "artifact", name: "图标.svg" })).toBe("svg-image");
    expect(artifactPreviewMode({ kind: "artifact", name: "清单.csv" })).toBe("table");
    expect(artifactPreviewMode({ kind: "artifact", name: "配置.json" })).toBe("code");
    expect(artifactPreviewMode({ kind: "image", name: "截图.png" })).toBe("none");
  });

  it("识别对话代码块中的 HTML / SVG / Mermaid / CSV 原型", () => {
    expect(detectCodeBlockPreviewKind("html", "<div class='card'>Hello</div>")).toBe("html");
    expect(detectCodeBlockPreviewKind("html", "/* just a comment */")).toBeNull();
    expect(detectCodeBlockPreviewKind("svg", "<svg viewBox='0 0 10 10'><circle cx='5' cy='5' r='4'/></svg>")).toBe("svg");
    expect(detectCodeBlockPreviewKind("mermaid", "flowchart TD\nA-->B")).toBe("mermaid");
    expect(detectCodeBlockPreviewKind("csv", "name,score\nAlice,98")).toBe("table");
    expect(detectCodeBlockPreviewKind("ts", "const x = 1;")).toBeNull();
  });

  it("提取 Markdown 目录大纲时跳过代码块内注释并对重名标题生成唯一锚点", () => {
    const md = [
      "# 产品规格",
      "## 概述",
      "```bash",
      "# 这不是标题",
      "```",
      "### 细节设计",
      "## 概述"
    ].join("\n");
    expect(extractMarkdownHeadings(md)).toEqual([
      { id: "产品规格", level: 1, text: "产品规格" },
      { id: "概述", level: 2, text: "概述" },
      { id: "细节设计", level: 3, text: "细节设计" },
      { id: "概述-2", level: 2, text: "概述" }
    ]);
  });

  it("按 RFC 4180 解析含引号、逗号与转义双引号的 CSV/TSV", () => {
    const csv = 'Name,Note,Score\n"Alice, A","Says ""Hi""",95\nBob,Simple,88';
    const parsed = parseDelimitedTable(csv, ",");
    expect(parsed.headers).toEqual(["Name", "Note", "Score"]);
    expect(parsed.rows).toEqual([
      ["Alice, A", 'Says "Hi"', "95"],
      ["Bob", "Simple", "88"]
    ]);
    expect(parsed.truncated).toBe(false);
  });
});

describe("HTML / SVG 原型安全沙箱与本地资源内联", () => {
  it("为 HTML 片段补全文档壳，对完整 HTML 保留原结构并注入桥接脚本", () => {
    const frag = buildHtmlSandboxDoc("<button>Click</button>", { previewId: "p1", theme: "dark", autoHeight: true });
    expect(frag).toContain("<!DOCTYPE html>");
    expect(frag).toContain('data-theme="dark"');
    expect(frag).toContain('data-ocira-bridge="1"');
    expect(frag).toContain("<button>Click</button>");

    const full = buildHtmlSandboxDoc("<!DOCTYPE html><html><head><title>Demo</title></head><body><h1>Hi</h1></body></html>", {
      previewId: "p2",
      theme: "light"
    });
    expect(full).toContain("<title>Demo</title>");
    expect(full).toContain('data-ocira-bridge="1"');
  });

  it("校验 iframe 桥接消息，拒绝非匹配 ID 与非 HTTP(S) 链接", () => {
    expect(parsePreviewBridgeMessage({ channel: PREVIEW_BRIDGE_CHANNEL, id: "p1", type: "link", href: "https://example.com" }, "p1")).toEqual({
      channel: PREVIEW_BRIDGE_CHANNEL,
      id: "p1",
      type: "link",
      href: "https://example.com"
    });
    expect(parsePreviewBridgeMessage({ channel: PREVIEW_BRIDGE_CHANNEL, id: "p1", type: "link", href: "javascript:alert(1)" }, "p1")).toBeNull();
    expect(parsePreviewBridgeMessage({ channel: PREVIEW_BRIDGE_CHANNEL, id: "other", type: "ready" }, "p1")).toBeNull();
  });

  it("SVG data URL 自动补全 xmlns 并安全编码中文字符", () => {
    const url = buildSvgDataUrl('<svg viewBox="0 0 100 40"><text x="10" y="20">中文原型</text></svg>');
    expect(url.startsWith("data:image/svg+xml;base64,")).toBe(true);
    const decoded = new TextDecoder().decode(Uint8Array.from(atob(url.split(",")[1]), (c) => c.charCodeAt(0)));
    expect(decoded).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(decoded).toContain("中文原型");
  });

  it("安全解析相对路径并内联工作区本地 CSS / JS / SVG 资源", async () => {
    expect(resolveRelativeWorkspacePath("/repo/demo/index.html", "./styles/main.css")).toBe("/repo/demo/styles/main.css");
    expect(resolveRelativeWorkspacePath("/repo/demo/index.html", "../shared/base.js")).toBe("/repo/shared/base.js");
    expect(resolveRelativeWorkspacePath("/repo/demo/index.html", "https://cdn.example.com/a.js")).toBeNull();
    expect(resolveRelativeWorkspacePath("/repo/demo/index.html", "#section")).toBeNull();

    const files: Record<string, string> = {
      "/repo/demo/app.css": "body { color: red; }",
      "/repo/demo/app.js": "console.log('ready');",
      "/repo/demo/icon.svg": '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>'
    };
    const html = `<head><link rel="stylesheet" href="./app.css"></head><body><img src="./icon.svg"><script src="./app.js"></script></body>`;
    const inlined = await inlineLocalHtmlAssets(html, "/repo/demo/index.html", async (abs) =>
      files[abs] ? { content: files[abs], binary: false } : null
    );
    expect(inlined).toContain("<style data-inlined-from=\"./app.css\">");
    expect(inlined).toContain("body { color: red; }");
    expect(inlined).toContain("console.log('ready');");
    expect(inlined).toContain("data:image/svg+xml;base64,");
  });
});

describe("离线 Mermaid SVG 渲染器", () => {
  it("渲染 flowchart（含 subgraph、分支标签与环路）且严格转义 XML 防止 XSS", () => {
    const res = renderMermaidSvg(
      `flowchart LR
      subgraph 核心链路
        A[用户输入] --> B{<script>alert(1)</script>}
        B -->|通过| C([生成原型])
        C -.->|迭代| A
      end`,
      "light"
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.diagramType).toBe("flowchart");
      expect(res.svg).toContain("<svg");
      expect(res.svg).toContain("核心链路");
      expect(res.svg).toContain("&lt;script&gt;");
      expect(res.svg).not.toContain("<script>");
      // 环路不产生空层膨胀，宽度应保持紧凑
      expect(res.width).toBeLessThan(900);
    }
  });

  it("支持 sequenceDiagram、stateDiagram-v2、pie、gantt、mindmap 与 erDiagram", () => {
    const seq = renderMermaidSvg("sequenceDiagram\nUser->>Agent: 生成文档\nNote over User,Agent: 实时预览\nAgent-->>User: 返回 Markdown");
    expect(seq.ok && seq.diagramType).toBe("sequenceDiagram");

    const state = renderMermaidSvg("stateDiagram-v2\n[*] --> Editing\nEditing --> Previewing : 切换预览\nPreviewing --> [*]");
    expect(state.ok && state.diagramType).toBe("stateDiagram");

    const pie = renderMermaidSvg('pie title 交付物分布\n"Markdown" : 45\n"HTML 原型" : 35\n"SVG" : 20');
    expect(pie.ok && pie.diagramType).toBe("pie");

    const gantt = renderMermaidSvg("gantt\ntitle 计划\nsection 阶段一\n设计 :done, 2d\n开发 :active, 4d");
    expect(gantt.ok && gantt.diagramType).toBe("gantt");

    const mind = renderMermaidSvg("mindmap\n  root((Ocira))\n    文档浏览\n    原型预览");
    expect(mind.ok && mind.diagramType).toBe("mindmap");

    const er = renderMermaidSvg("erDiagram\nUSER ||--o{ ORDER : places\nUSER {\n  string id\n}");
    expect(er.ok && er.diagramType).toBe("erDiagram");

    const unknown = renderMermaidSvg("quadrantChart\nx-axis Low --> High");
    expect(unknown.ok).toBe(false);
  });
});

describe("右侧预览画布状态管理 (usePreviewStore)", () => {
  const initialShell = useShell.getState();
  const initialPreview = usePreviewStore.getState();
  afterEach(() => {
    vi.unstubAllGlobals();
    useShell.setState(initialShell, true);
    usePreviewStore.setState(initialPreview, true);
  });

  it("打开预览项时自动拉起 RightDock preview 标签并按路径去重", () => {
    vi.stubGlobal("localStorage", { setItem: vi.fn(), getItem: () => null });
    const id1 = usePreviewStore.getState().openPreview({
      title: "PRD.md",
      kind: "markdown",
      content: "# V1",
      source: "file",
      filePath: "/repo/docs/PRD.md"
    });
    expect(useShell.getState()).toMatchObject({ dockOpen: true, dockTab: "preview" });
    expect(usePreviewStore.getState().items).toHaveLength(1);

    const id2 = usePreviewStore.getState().openPreview({
      title: "PRD.md",
      kind: "markdown",
      content: "# V2",
      source: "file",
      filePath: "/repo/docs/PRD.md"
    });
    expect(id2).toBe(id1);
    expect(usePreviewStore.getState().items).toHaveLength(1);
    expect(usePreviewStore.getState().items[0].content).toBe("# V2");
  });
});
