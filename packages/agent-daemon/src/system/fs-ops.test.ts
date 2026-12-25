import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readBatch, readFile } from "./fs-ops.js";

/** 1x1 透明 PNG */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let dir: string;

beforeEach(() => {
  // fs-ops 会拒绝系统核心目录（macOS 的 os.tmpdir() 落在 /var 下），所以用 home 下的临时目录
  dir = fs.mkdtempSync(path.join(os.homedir(), ".myagent-fsops-test-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("readFile", () => {
  it("默认按文本读取", () => {
    const file = path.join(dir, "note.md");
    fs.writeFileSync(file, "# 标题\n", "utf8");
    const result = readFile(file);
    expect(result.content).toBe("# 标题\n");
    expect(result.binary).toBe(false);
    expect(result.dataUrl).toBeUndefined();
  });

  it("encoding:base64 时返回 data URL，供聊天内图片素材预览", () => {
    const file = path.join(dir, "hero.png");
    fs.writeFileSync(file, Buffer.from(PNG_BASE64, "base64"));
    const result = readFile(file, { encoding: "base64" });
    expect(result.mimeType).toBe("image/png");
    expect(result.dataUrl).toBe(`data:image/png;base64,${PNG_BASE64}`);
    expect(result.content).toBe("");
    expect(result.binary).toBe(true);
    expect(result.size).toBe(Buffer.from(PNG_BASE64, "base64").length);
  });

  it("SVG 也能走 base64 预览，且 MIME 由扩展名/内容推断", () => {
    const file = path.join(dir, "logo.svg");
    fs.writeFileSync(file, "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>", "utf8");
    const result = readFile(file, { encoding: "base64" });
    expect(result.mimeType).toBe("image/svg+xml");
    expect(result.dataUrl?.startsWith("data:image/svg+xml;base64,")).toBe(true);
  });

  it("目录与超限文件在 base64 模式下报错而不是返回垃圾数据", () => {
    expect(() => readFile(dir, { encoding: "base64" })).toThrow(/目录/);
    const huge = path.join(dir, "huge.png");
    fs.writeFileSync(huge, Buffer.alloc(9 * 1024 * 1024, 1));
    expect(() => readFile(huge, { encoding: "base64" })).toThrow(/预览上限/);
  });
});

it("fs.readBatch preserves single-file previews and isolates missing or invalid paths", async () => {
  const text = path.join(dir, "a.txt");
  const binary = path.join(dir, "a.png");
  const large = path.join(dir, "big.txt");
  fs.writeFileSync(text, "hello");
  fs.writeFileSync(binary, Buffer.from(PNG_BASE64, "base64"));
  fs.writeFileSync(large, Buffer.alloc(2 * 1024 * 1024 + 1, 65));
  const paths = [text, "relative", dir, binary, large, text + ".missing"];
  const result = await readBatch({ paths });
  expect(result).toHaveLength(paths.length);
  for (const index of [0, 3, 4]) expect(result[index]).toEqual(readFile(paths[index]));
  for (const index of [1, 2, 5]) expect(result[index]).toMatchObject({ path: paths[index], error: expect.any(String) });
  await expect(readBatch({ paths: [] })).rejects.toThrow();
  await expect(readBatch({ paths: Array(9).fill(text) })).rejects.toThrow();
});
