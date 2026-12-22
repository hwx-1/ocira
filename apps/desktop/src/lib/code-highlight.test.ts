import { describe, expect, it } from "vitest";
import { highlightCode, inferHighlightLangFromPath } from "./code-highlight";

describe("highlightCode", () => {
  it("高亮 TypeScript 关键字、字符串、注释、函数调用与类型名", () => {
    const tokens = highlightCode(`// 注释\nexport async function run(cfg: MyConfig) {\n  return "ok";\n}`, "tsx");
    expect(tokens.some((t) => t.kind === "comment" && t.text.includes("// 注释"))).toBe(true);
    expect(tokens.some((t) => t.kind === "keyword" && t.text === "export")).toBe(true);
    expect(tokens.some((t) => t.kind === "keyword" && t.text === "async")).toBe(true);
    expect(tokens.some((t) => t.kind === "fn" && t.text === "run")).toBe(true);
    expect(tokens.some((t) => t.kind === "type" && t.text === "MyConfig")).toBe(true);
    expect(tokens.some((t) => t.kind === "string" && t.text === '"ok"')).toBe(true);
    expect(tokens.map((t) => t.text).join("")).toBe(`// 注释\nexport async function run(cfg: MyConfig) {\n  return "ok";\n}`);
  });

  it("高亮 JSON 属性键、字符串、布尔值与数字", () => {
    const src = `{"enabled": true, "count": 42, "name": "ocira"}`;
    const tokens = highlightCode(src, "json");
    expect(tokens.some((t) => t.kind === "prop" && t.text === '"enabled"')).toBe(true);
    expect(tokens.some((t) => t.kind === "keyword" && t.text === "true")).toBe(true);
    expect(tokens.some((t) => t.kind === "number" && t.text === "42")).toBe(true);
    expect(tokens.some((t) => t.kind === "string" && t.text === '"ocira"')).toBe(true);
    expect(tokens.map((t) => t.text).join("")).toBe(src);
  });

  it("高亮 unified diff 增删行与 hunk 头", () => {
    const diff = `@@ -1,2 +1,2 @@\n-old\n+new`;
    const tokens = highlightCode(diff, "diff");
    expect(tokens.some((t) => t.kind === "diff-hunk" && t.text.startsWith("@@"))).toBe(true);
    expect(tokens.some((t) => t.kind === "diff-del" && t.text.startsWith("-old"))).toBe(true);
    expect(tokens.some((t) => t.kind === "diff-add" && t.text.startsWith("+new"))).toBe(true);
  });

  it("超大文本安全降级为 plain 不卡顿，并按文件路径正确推断语言", () => {
    const huge = "x".repeat(50_000);
    expect(highlightCode(huge, "ts")).toEqual([{ kind: "plain", text: huge }]);
    expect(inferHighlightLangFromPath("apps/desktop/src/GroupChatView.tsx")).toBe("ts");
    expect(inferHighlightLangFromPath("src-tauri/src/lib.rs")).toBe("rust");
  });
});
