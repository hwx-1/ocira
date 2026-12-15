import { describe, expect, it } from "vitest";
import { applyUnifiedDiff, diffStat, exceedsDiffBudget, listHunks } from "./unified-diff";

const SINGLE = [
  "--- src/lib/api.ts",
  "+++ src/lib/api.ts",
  "@@ -1,4 +1,4 @@",
  " export async function fetchUser(id: string) {",
  "-  const res = await fetch(`/api/users/${id}`);",
  "+  const res = await fetch(`/api/users/${id}`, { signal });",
  "   return res.json();",
  " }"
].join("\n");

const ORIGINAL = [
  "export async function fetchUser(id: string) {",
  "  const res = await fetch(`/api/users/${id}`);",
  "  return res.json();",
  "}"
].join("\n");

const MULTI = [
  "--- f.ts",
  "+++ f.ts",
  "@@ -1,2 +1,2 @@",
  " a",
  "-b",
  "+B",
  "@@ -7,2 +7,2 @@",
  " g",
  "-h",
  "+H"
].join("\n");

const MULTI_ORIGINAL = ["a", "b", "c", "d", "e", "f", "g", "h"].join("\n");

describe("applyUnifiedDiff", () => {
  it("把单块补丁套回原文", () => {
    const result = applyUnifiedDiff(ORIGINAL, SINGLE);
    expect(result).toBe(
      [
        "export async function fetchUser(id: string) {",
        "  const res = await fetch(`/api/users/${id}`, { signal });",
        "  return res.json();",
        "}"
      ].join("\n")
    );
  });

  it("支持多块补丁，块之间保持未改动的中间行", () => {
    expect(applyUnifiedDiff(MULTI_ORIGINAL, MULTI)).toBe(["a", "B", "c", "d", "e", "f", "g", "H"].join("\n"));
  });

  it("逐块接受：被丢弃的块整段保留原文", () => {
    const result = applyUnifiedDiff(MULTI_ORIGINAL, MULTI, { accept: [false, true] });
    expect(result).toBe(["a", "b", "c", "d", "e", "f", "g", "H"].join("\n"));
  });

  it("全部丢弃时等同于原文", () => {
    expect(applyUnifiedDiff(MULTI_ORIGINAL, MULTI, { accept: [false, false] })).toBe(MULTI_ORIGINAL);
  });

  it("上下文对不上时返回 null（不猜）", () => {
    expect(applyUnifiedDiff("x\ny\n", SINGLE)).toBeNull();
  });

  it("忽略 \\\\ No newline at end of file 标记", () => {
    const patch = ["--- f", "+++ f", "@@ -1,1 +1,1 @@", "-a", "+b", "\\ No newline at end of file"].join("\n");
    expect(applyUnifiedDiff("a", patch)).toBe("b");
  });

  it("没有 hunk 的文本返回 null", () => {
    expect(applyUnifiedDiff("a", "--- f\n+++ f\n")).toBeNull();
  });
});

describe("listHunks", () => {
  it("给出每块的增删行数与序号", () => {
    expect(listHunks(MULTI)).toEqual([
      { index: 0, header: "@@ -1,2 +1,2 @@", added: 1, removed: 1 },
      { index: 1, header: "@@ -7,2 +7,2 @@", added: 1, removed: 1 }
    ]);
  });
});

describe("diffStat", () => {
  it("合计增删行，不把 --- / +++ 文件头算进去", () => {
    expect(diffStat(MULTI)).toEqual({ added: 2, removed: 2 });
  });
});

describe("large file review", () => {
  it("does not exceed the engine argument limit for long prefixes or suffixes", () => {
    const middle = "a\n".repeat(160_000);
    const file = "first\n" + middle + "last";
    expect(applyUnifiedDiff(file, "@@ -1 +1 @@\n-first\n+start")).toBe("start\n" + middle + "last");
    expect(applyUnifiedDiff(file, "@@ -160002 +160002 @@\n-last\n+end")).toBe("first\n" + middle + "end");
  });

  it("bounds line counts, minified lines and bytes before mounting a diff", () => {
    expect(exceedsDiffBudget("hello\r\nworld", 2)).toBe(false);
    expect(exceedsDiffBudget("a\n".repeat(50_000))).toBe(true);
    expect(exceedsDiffBudget("x".repeat(100_001))).toBe(true);
    expect(exceedsDiffBudget(("x".repeat(500) + "\n").repeat(5_000))).toBe(true);
  });
});
