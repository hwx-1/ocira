import { describe, expect, it } from "vitest";
import { buildSideBySideRows, formatDiffAnnotationsPrompt, parseUnifiedDiff } from "./unified-diff";

describe("unified-diff 解析与行级批注构造", () => {
  it("按文件解析 hunk、增删行号与统计", () => {
    const raw = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,3 +10,4 @@ export function run() {",
      " const x = 1;",
      "-const y = 2;",
      "+const y = 3;",
      "+const z = x + y;",
      " return z;",
      "diff --git a/src/b.ts b/src/b.ts",
      "--- /dev/null",
      "+++ b/src/b.ts",
      "@@ -0,0 +1,2 @@",
      "+export const ok = true;",
      "+export const version = 2;"
    ].join("\n");

    const files = parseUnifiedDiff(raw);
    expect(files).toHaveLength(2);
    expect(files[0].path).toBe("src/a.ts");
    expect(files[0].additions).toBe(2);
    expect(files[0].deletions).toBe(1);
    const addedLine = files[0].lines.find((l) => l.kind === "add" && l.text === "const z = x + y;");
    expect(addedLine?.newLine).toBe(12);
    expect(files[1].path).toBe("src/b.ts");
    expect(files[1].additions).toBe(2);
  });

  it("将行级批注格式化为 Orca 风格的 path:line 修订指令", () => {
    const prompt = formatDiffAnnotationsPrompt([
      {
        id: "1",
        filePath: "src/a.ts",
        line: 12,
        snippet: "const z = x + y;",
        comment: "这里应做空值兜底"
      }
    ]);
    expect(prompt).toContain("`src/a.ts:12`");
    expect(prompt).toContain("const z = x + y;");
    expect(prompt).toContain("这里应做空值兜底");
  });
});

it("decodes quoted Git paths without treating hunk content as file headers", () => {
  const quoted = "src/\\346\\265\\213\\350\\257\\225.ts";
  const files = parseUnifiedDiff([
    'diff --git "a/' + quoted + '" "b/' + quoted + '"',
    '--- "a/' + quoted + '"',
    '+++ "b/' + quoted + '"',
    "@@ -3 +3 @@",
    "--- title", "+++ title"
  ].join("\n"));
  expect(files).toMatchObject([{ path: "src/测试.ts", additions: 1, deletions: 1 }]);
});

it("pairs deletions and additions cleanly for side-by-side diff rows", () => {
  const [file] = parseUnifiedDiff([
    "diff --git a/src/a.ts b/src/a.ts",
    "@@ -1,3 +1,4 @@",
    " const x = 1;",
    "-const y = 2;",
    "+const y = 3;",
    "+const z = 4;",
    " return x;"
  ].join("\n"));
  const rows = buildSideBySideRows(file.lines);
  expect(rows).toHaveLength(5);
  expect(rows[0]).toMatchObject({ kind: "meta" });
  expect(rows[1]).toMatchObject({ kind: "pair", left: { kind: "ctx", oldLine: 1 }, right: { kind: "ctx", newLine: 1 } });
  expect(rows[2]).toMatchObject({ kind: "pair", left: { kind: "del", text: "const y = 2;" }, right: { kind: "add", text: "const y = 3;" } });
  expect(rows[3]).toMatchObject({ kind: "pair", left: null, right: { kind: "add", text: "const z = 4;" } });
  expect(rows[4]).toMatchObject({ kind: "pair", left: { kind: "ctx", oldLine: 3 }, right: { kind: "ctx", newLine: 4 } });
});
