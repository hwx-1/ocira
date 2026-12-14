import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GeneratedAssetCards } from "./GeneratedAssetCards";
import type { GeneratedAssetView } from "../../lib/generated-assets";

const IMAGE: GeneratedAssetView = {
  path: "myagent-assets/logo.svg",
  name: "logo.svg",
  detail: "SVG 矢量素材，96 B",
  kind: "image",
  bytes: 96
};

const PDF: GeneratedAssetView = {
  path: "myagent-assets/report.pdf",
  name: "report.pdf",
  detail: "PDF，2.05 MB",
  kind: "pdf",
  bytes: 2149581
};

describe("GeneratedAssetCards", () => {
  it("没有素材时不渲染任何内容", () => {
    expect(renderToStaticMarkup(<GeneratedAssetCards assets={[]} projectPath="/proj" />)).toBe("");
  });

  it("列出真实落盘路径、种类与体积，并给出打开 / 复制入口", () => {
    const html = renderToStaticMarkup(<GeneratedAssetCards assets={[IMAGE, PDF]} projectPath="/proj" />);
    expect(html).toContain("已生成素材 · 已写入项目（2）");
    expect(html).toContain("logo.svg");
    expect(html).toContain("myagent-assets/logo.svg");
    expect(html).toContain("myagent-assets/report.pdf");
    expect(html).toContain("图片");
    expect(html).toContain("PDF");
    expect(html).toContain("2.05 MB");
    expect(html).toContain("打开");
    expect(html).toContain("路径");
    // 图片卡片在拿到预览前是可点击的占位区
    expect(html).toContain("点击加载预览");
  });

  it("没有项目目录时卡片仍可见，但打开按钮禁用（只能复制路径）", () => {
    const html = renderToStaticMarkup(<GeneratedAssetCards assets={[IMAGE]} />);
    expect(html).toContain("已生成素材（1）");
    expect(html).toContain("logo.svg");
    expect(html).toContain("无法预览");
    expect(html).toMatch(/disabled=""[^>]*title="未绑定项目目录，无法打开"|title="未绑定项目目录，无法打开"[^>]*disabled=""/);
  });
});
