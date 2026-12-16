import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GENERATED_ASSET_DIR,
  extractGeneratedAssets,
  ingestGeneratedAssets,
  persistGeneratedAssets
} from "./generated-assets.js";

/** 1x1 透明 PNG */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const SVG_SOURCE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
  <circle cx="12" cy="12" r="10" fill="#4f46e5" />
</svg>`;

let project: string;

beforeEach(() => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-assets-"));
});

afterEach(() => {
  fs.rmSync(project, { recursive: true, force: true });
});

describe("extractGeneratedAssets", () => {
  it("识别 svg 代码块并从信息串/注释里取文件名", () => {
    const assets = extractGeneratedAssets(["看这个图标：", "```svg logo.svg", SVG_SOURCE, "```"].join("\n"));
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({ name: "logo.svg", mimeType: "image/svg+xml" });
    expect(assets[0].text).toContain("<circle");
  });

  it("没有文件名时回退到首行注释，再回退到默认名", () => {
    const commented = extractGeneratedAssets(["```svg", "<!-- badge.svg -->", SVG_SOURCE, "```"].join("\n"));
    expect(commented[0].name).toBe("badge.svg");
    const fallback = extractGeneratedAssets(["```svg", SVG_SOURCE, "```"].join("\n"));
    expect(fallback[0].name).toBe("asset-1.svg");
  });

  it("识别 data URL 图片与显式 myagent-asset 协议块", () => {
    const inline = extractGeneratedAssets(`![hero](${"data:image/png;base64,"}${PNG_BASE64})`);
    expect(inline).toHaveLength(1);
    expect(inline[0].mimeType).toBe("image/png");
    expect(inline[0].source).toContain("data:image/png;base64,");

    const protocol = extractGeneratedAssets(
      ['```myagent-asset {"name":"icon.png","mimeType":"image/png"}', PNG_BASE64, "```"].join("\n")
    );
    expect(protocol).toHaveLength(1);
    expect(protocol[0]).toMatchObject({ name: "icon.png", mimeType: "image/png" });
  });

  it("普通代码块与伪造的 base64 不会被当成素材", () => {
    const code = extractGeneratedAssets(["```ts", "export const a = 1;", "```"].join("\n"));
    expect(code).toHaveLength(0);
    // 声明成 png 但内容不是图片（例如模型把报错文本塞进代码块）
    const fake = extractGeneratedAssets(["```png", Buffer.from("Error: not an image").toString("base64"), "```"].join("\n"));
    expect(fake).toHaveLength(0);
  });
});

describe("ingestGeneratedAssets", () => {
  const enabled = { mode: "workspace-write", allowNetwork: false, autoSaveChatAssets: true } as const;
  const replyWithAsset = ["```svg logo.svg", SVG_SOURCE, "```"].join("\n");

  it("默认和只读模式都保留原文，不向项目写入素材", () => {
    for (const sandbox of [undefined, { ...enabled, autoSaveChatAssets: false }, { ...enabled, mode: "read-only" as const }]) {
      const result = ingestGeneratedAssets({ text: replyWithAsset, projectPath: project, sandbox });
      expect(result.assets).toEqual([]);
      expect(result.text).toBe(replyWithAsset);
      expect(fs.readdirSync(project)).toEqual([]);
    }
  });

  it("显式保存也不创建或改写项目的 .gitignore", () => {
    fs.mkdirSync(path.join(project, ".git"));
    const ignore = path.join(project, ".gitignore");
    const save = () => ingestGeneratedAssets({ text: replyWithAsset, projectPath: project, sandbox: enabled });
    expect(save().assets).toHaveLength(1);
    expect(fs.existsSync(ignore)).toBe(false);
    fs.writeFileSync(ignore, "node_modules/\r\n# project");
    expect(save().assets).toHaveLength(1);
    expect(fs.readFileSync(ignore, "utf8")).toBe("node_modules/\r\n# project");
  });

  it("素材目录是链接时不向链接目标写入", () => {
    const other = path.join(project, "other");
    fs.mkdirSync(other);
    fs.symlinkSync(other, path.join(project, GENERATED_ASSET_DIR), process.platform === "win32" ? "junction" : "dir");
    const result = ingestGeneratedAssets({ text: replyWithAsset, projectPath: project, sandbox: enabled });
    expect(result.assets).toEqual([]);
    expect(result.text).toBe(replyWithAsset);
    expect(fs.readdirSync(other)).toEqual([]);
  });

  it("同名文件耗尽重试次数也不能覆盖已有素材", () => {
    const dir = path.join(project, GENERATED_ASSET_DIR);
    fs.mkdirSync(dir);
    for (let i = 1; i <= 50; i++) fs.writeFileSync(path.join(dir, i === 1 ? "logo.svg" : `logo-${i}.svg`), "mine");
    const result = ingestGeneratedAssets({ text: replyWithAsset, projectPath: project, sandbox: enabled });
    expect(result.assets).toEqual([]);
    expect(fs.readFileSync(path.join(dir, "logo-50.svg"), "utf8")).toBe("mine");
  });

  it("把 SVG 素材写进项目目录并在消息里列出真实路径", () => {
    const reply = ["已为你生成图标：", "```svg logo.svg", SVG_SOURCE, "```"].join("\n");
    const result = ingestGeneratedAssets({ sandbox: enabled, text: reply, projectPath: project });

    const file = path.join(project, GENERATED_ASSET_DIR, "logo.svg");
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toContain("<circle");
    expect(result.assets.map((a) => a.path)).toEqual([`${GENERATED_ASSET_DIR}/logo.svg`]);
    expect(result.text).toContain("logo.svg");
    expect(result.text).toContain("已写入项目目录");
    // 源码仍保留在正文里，用户能核对生成结果
    expect(result.text).toContain("<circle");
  });

  it("把正文里的 data URL 换成落盘路径，避免消息里塞满 base64", () => {
    const reply = `这是生成的图片：\n\n![hero](data:image/png;base64,${PNG_BASE64})`;
    const result = ingestGeneratedAssets({ sandbox: enabled, text: reply, projectPath: project });

    const file = path.join(project, GENERATED_ASSET_DIR, "hero.png");
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file)).toEqual(Buffer.from(PNG_BASE64, "base64"));
    expect(result.text).not.toContain("data:image/png;base64");
    expect(result.text).toContain(`${GENERATED_ASSET_DIR}/hero.png`);
  });

  it("未绑定项目时不落盘，正文原样返回", () => {
    const reply = ["```svg logo.svg", SVG_SOURCE, "```"].join("\n");
    const result = ingestGeneratedAssets({ sandbox: enabled, text: reply, projectPath: undefined });
    expect(result.assets).toEqual([]);
    expect(result.text).toBe(reply);
    expect(result.dropped).toBe(1);
  });

  it("项目目录不存在时静默放弃，不影响消息", () => {
    const reply = ["```svg logo.svg", SVG_SOURCE, "```"].join("\n");
    const missing = path.join(project, "not-exist");
    const result = ingestGeneratedAssets({ sandbox: enabled, text: reply, projectPath: missing });
    expect(result.assets).toEqual([]);
    expect(result.text).toBe(reply);
  });

  it("同名同内容复用文件，同名异内容自动改名，不覆盖已有素材", () => {
    const other = SVG_SOURCE.replace("#4f46e5", "#16a34a");
    const assets = extractGeneratedAssets(
      ["```svg logo.svg", SVG_SOURCE, "```", "", "```svg logo.svg", other, "```"].join("\n")
    );
    expect(assets).toHaveLength(2);
    const persisted = persistGeneratedAssets({ projectPath: project, assets });
    expect(persisted.map((a) => a.path)).toEqual([
      `${GENERATED_ASSET_DIR}/logo.svg`,
      `${GENERATED_ASSET_DIR}/logo-2.svg`
    ]);

    // 再次写入同样内容：复用，不再产生新文件
    const again = persistGeneratedAssets({ projectPath: project, assets: extractGeneratedAssets(["```svg logo.svg", SVG_SOURCE, "```"].join("\n")) });
    expect(again.map((a) => a.path)).toEqual([`${GENERATED_ASSET_DIR}/logo.svg`]);
    expect(fs.readdirSync(path.join(project, GENERATED_ASSET_DIR)).sort()).toEqual(["logo-2.svg", "logo.svg"]);
  });

  it("文件名里的目录穿越与非法字符被清理，落盘路径始终在项目目录内", () => {
    const reply = ['```myagent-asset {"name":"../../evil/logo.svg","mimeType":"image/svg+xml"}', SVG_SOURCE, "```"].join("\n");
    const result = ingestGeneratedAssets({ sandbox: enabled, text: reply, projectPath: project });
    expect(result.assets).toHaveLength(1);
    const relative = result.assets[0].path;
    expect(relative.startsWith(`${GENERATED_ASSET_DIR}/`)).toBe(true);
    expect(relative).not.toContain("..");
    expect(fs.existsSync(path.join(project, relative))).toBe(true);
    expect(fs.readdirSync(path.join(project, GENERATED_ASSET_DIR))).toEqual(["logo.svg"]);
  });
});
