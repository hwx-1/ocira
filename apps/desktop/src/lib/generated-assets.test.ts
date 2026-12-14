import { describe, expect, it } from "vitest";
import { parseGeneratedAssets } from "./generated-assets";

const NOTICE = [
  "**已生成素材（已写入项目目录，可在文件面板查看）**",
  "- `myagent-assets/logo.svg`（SVG 矢量素材，96 B）",
  "- `myagent-assets/hero.png`（图片，1.2 KB）"
].join("\n");

describe("parseGeneratedAssets", () => {
  it("把落盘清单拆成正文 + 素材卡片数据", () => {
    const text = `这是你要的图标与头图。\n\n${NOTICE}`;
    const { body, assets } = parseGeneratedAssets(text);

    expect(body).toBe("这是你要的图标与头图。");
    expect(assets).toEqual([
      { path: "myagent-assets/logo.svg", name: "logo.svg", detail: "SVG 矢量素材，96 B", kind: "image", bytes: 96 },
      { path: "myagent-assets/hero.png", name: "hero.png", detail: "图片，1.2 KB", kind: "image", bytes: 1229 }
    ]);
  });

  it("没有清单时原样返回正文", () => {
    const text = "普通回复，没有任何素材。";
    expect(parseGeneratedAssets(text)).toEqual({ body: text, assets: [] });
    expect(parseGeneratedAssets("")).toEqual({ body: "", assets: [] });
  });

  it("标题存在但条目格式不符时不吞掉正文", () => {
    const text = ["我生成了一些东西：", "**已生成素材（已写入项目目录，可在文件面板查看）**", "（这里本该是清单）"].join("\n");
    const result = parseGeneratedAssets(text);
    expect(result.assets).toEqual([]);
    expect(result.body).toBe(text);
  });

  it("按扩展名与描述识别种类，并解析 MB 级体积", () => {
    const notice = [
      "**已生成素材（已写入项目目录，可在文件面板查看）**",
      "- `myagent-assets/report.pdf`（PDF，2.05 MB）",
      "- `myagent-assets/font.woff2`（字体，18.0 KB）",
      "- `myagent-assets/spec.md`（Markdown 文档，640 B）",
      "- `myagent-assets/中文 图标.svg`（SVG 矢量素材，128 B）"
    ].join("\n");
    const { body, assets } = parseGeneratedAssets(`说明\n\n${notice}`);

    expect(body).toBe("说明");
    expect(assets.map((a) => [a.name, a.kind, a.bytes])).toEqual([
      ["report.pdf", "pdf", Math.round(2.05 * 1024 * 1024)],
      ["font.woff2", "font", Math.round(18 * 1024)],
      ["spec.md", "text", 640],
      ["中文 图标.svg", "image", 128]
    ]);
  });

  it("路径里带目录时取文件名，且不会把清单文本留在正文里", () => {
    const text = `见附件。\n\n${NOTICE}\n\n以上。`;
    const { body, assets } = parseGeneratedAssets(text);
    expect(assets.map((a) => a.name)).toEqual(["logo.svg", "hero.png"]);
    // 清单之后还有内容时，只移除清单本身（保留后面的段落）
    expect(body).toContain("见附件。");
    expect(body).not.toContain("已生成素材");
  });
});
