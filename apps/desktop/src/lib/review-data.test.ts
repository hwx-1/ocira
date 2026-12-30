import { describe, expect, it, vi } from "vitest";
import type { GitChangesResult, GitFileDiffResult, GitReviewTargets, PrStatusResult } from "@myagent/protocol-sdk";
import { createDiffReader, defaultComparison, keepReviewedFiles, matchReviewFile, pinnedReview } from "./review-data";
import { buildReviewFeedback } from "./unified-diff";
import { buildPrFeedback } from "./pr-feedback";
import { findMatches, reviewLines } from "../components/changes/review-lines";

const diff = (path: string, patch = "") => ({ path, oldText: "", newText: "", patch, newLineCount: 11 } as GitFileDiffResult);

describe("变更范围与读取", () => {
  it("相同文件共享读取和缓存，切换范围后丢弃过期结果与未开始的读取", async () => {
    const resolve: ((result: GitFileDiffResult) => void)[] = [];
    const load = vi.fn((_path: string) => new Promise<GitFileDiffResult>(done => resolve.push(done)));
    const reader = createDiffReader(load, 1);
    const first = reader.read("a");
    expect(reader.read("a")).toBe(first);
    const queued = reader.read("b");
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(1);
    reader.reset();
    const latest = reader.read("a");
    const settled = Promise.allSettled([first, queued]);
    resolve[0](diff("a", "old"));
    expect((await settled).map(r => r.status)).toEqual(["rejected", "rejected"]);
    expect(load.mock.calls).toEqual([["a"], ["a"]]);
    resolve[1](diff("a", "new"));
    expect(await latest).toMatchObject({ patch: "new" });
    expect(await reader.read("a")).toBe(await latest);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("错误路径不会污染缓存，允许立即重试", async () => {
    const load = vi.fn().mockResolvedValueOnce(diff("b")).mockResolvedValueOnce(diff("a"));
    const reader = createDiffReader(load);
    await expect(reader.read("a")).rejects.toThrow("文件已改变");
    expect((await reader.read("a")).path).toBe("a");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("固定服务端解析的提交和轮次，旧引擎缺少版本时停止", () => {
    const range = { scope: "branch" as const, headRef: "HEAD", baseRef: "refs/remotes/origin/main" };
    const list = { scope: "branch", headRef: "pinned-a", baseRef: "pinned-b" } as GitChangesResult;
    expect(pinnedReview(range, list)).toMatchObject({ headRef: "pinned-a", baseRef: "pinned-b" });
    expect(() => pinnedReview(range, { ...list, headRef: undefined })).toThrow("缺少比较版本");
    expect(() => pinnedReview({ scope: "turn" }, { scope: "turn" } as GitChangesResult)).toThrow("缺少比较版本");
    expect(() => pinnedReview({ scope: "commit" }, { scope: "working" } as GitChangesResult)).toThrow("不支持");
  });

  it("比较默认选上游，唯一的本地分支不会与自身对比", () => {
    const root = { name: "main", ref: "refs/heads/main" };
    const remote = { name: "upstream/main", ref: "refs/remotes/upstream/main" };
    const single = { branch: "main", branches: [root] } as GitReviewTargets;
    expect(defaultComparison(single)).toBeUndefined();
    expect(defaultComparison({ ...single, upstream: remote.name, branches: [root, remote] } as GitReviewTargets)).toBe(remote);
  });

  it("每个审阅标记按版本失效，删除、同名替换和旧引擎都不会错误继承", () => {
    const old = ["a", "b", "c"].map(path => ({ path, status: " M", reviewVersion: "first" }));
    const viewed = new Set(["a", "b", "c"]);
    expect(keepReviewedFiles(viewed, old, old.slice().reverse())).toBe(viewed);
    const updated = [{ ...old[0], reviewVersion: "second" }, old[2]];
    expect([...keepReviewedFiles(viewed, old, updated)]).toEqual(["c"]);
    const legacy = { path: "a", status: " M", additions: 1 };
    expect(keepReviewedFiles(viewed, [legacy], [{ ...legacy, additions: 2 }]).size).toBe(0);
  });

  it("同名文件不会跳错位置，支持绝对路径和反斜杠", () => {
    const files = [{ path: "a/page.ts" }, { path: "b/page.ts" }];
    expect(matchReviewFile(files, "page.ts")).toBeUndefined();
    expect(matchReviewFile(files, "C:\\demo\\a\\page.ts")).toBe("a/page.ts");
    expect(matchReviewFile(files, "./b/page.ts")).toBe("b/page.ts");
  });
});

it("差异间隔和折叠空白保留原始行号，查找只匹配可见行", () => {
  const file = diff("x", "@@ -3,2 +3,2 @@\n-a b\n+a  b\n next\n@@ -8 +8 @@\n-old\n+NEW New\n");
  const rows = reviewLines(file, true);
  expect(rows.filter(r => r.gap).map(r => r.gap)).toEqual([
    { start: 1, count: 2 }, { start: 5, count: 3 }, { start: 9, count: 3 }
  ]);
  expect(rows[1]).toMatchObject({ kind: "ctx", newLine: 3, oldLine: 3 });
  expect(findMatches(file.path, rows, "new").map(m => m.offset)).toEqual([0, 4]);
  expect(findMatches(file.path, rows, "new", 1)).toHaveLength(1);
  expect(reviewLines({ ...file, truncated: true }, false)).toEqual([]);
  expect(reviewLines({ ...file, binary: true }, false)).toEqual([]);
});

it("审阅与 PR 反馈只要求保留工作区改动，不代替用户批准提交或推送", () => {
  const line = buildReviewFeedback([{ key: "n", file: "a.ts", side: "old", line: 2, text: "恢复判断", code: "- guard" }]);
  expect(line).toContain("a.ts:2（被删除的行）");
  const feedback = buildPrFeedback({ checks: [], comments: [], reviewComments: [] } as unknown as PrStatusResult);
  for (const text of [feedback, line]) {
    expect(text).toContain("保留改动供我审阅");
    expect(text).not.toMatch(/自动提交|提交并推送|git push/);
  }
});
