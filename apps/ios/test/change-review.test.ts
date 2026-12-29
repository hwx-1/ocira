import assert from "node:assert/strict";
import test from "node:test";
import { deliverReview, loadReview, parsePatch, readFilePatch } from "../src/tasks/change-review";

const worktree = { id: "t1", isolation: "worktree", workspacePath: "/Projects/sample" } as const;
const local = { ...worktree, isolation: "local" } as const;
const patch = [
  "diff --git a/src/data.ts b/src/data.ts", "index 123..456 100644",
  "--- a/src/data.ts", "+++ b/src/data.ts",
  "@@ -7,3 +7,4 @@", " one", "---old", "+++new", "+", " end",
  "@@ -52 +53 @@ function read()", "-old", "\\ No newline at end of file", "+new"
].join("\r\n");

function mock(responses: Record<string, unknown>) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  return { calls, async request<T>(method: string, params: Record<string, unknown>) {
    calls.push([method, params]);
    const result = responses[method];
    if (result instanceof Error) throw result;
    assert.ok(result, "Unexpected request: " + method);
    return result as T;
  } };
}

test("iOS review: unified diff keeps both line numbers and preserves signs inside hunks", () => {
  const { additions, deletions, rows, truncated } = parsePatch(patch);
  assert.deepEqual([additions, deletions, truncated], [3, 2, false]);
  assert.deepEqual(rows, [
    { kind: "context", before: 7, after: 7, text: "one" },
    { kind: "removed", before: 8, text: "--old" },
    { kind: "added", after: 8, text: "++new" },
    { kind: "added", after: 9, text: "" },
    { kind: "context", before: 9, after: 10, text: "end" },
    { kind: "gap", text: "function read()" },
    { kind: "removed", before: 52, text: "old" },
    { kind: "note", text: "文件末尾没有换行符" },
    { kind: "added", after: 53, text: "new" }
  ]);
});

test("iOS review: large patches are not silently capped and incomplete hunks are flagged", () => {
  const large = "@@ -0,0 +1,2200 @@\n" + "+row\n".repeat(2200);
  assert.equal(parsePatch(large).rows.at(-1)?.after, 2200);
  assert.equal(parsePatch(large).truncated, false);
  assert.equal(parsePatch(large.slice(0, -10)).truncated, true);
  assert.equal(parsePatch(large + "\n[diff truncated after 14000 characters]").truncated, true);
  assert.equal(parsePatch("@@ -10,2 +9,0 @@\n-a\n-b\n").truncated, false);
});

test("iOS review: use per-file task scope, skip binary data, and never parse the coarse snapshot as complete", async () => {
  const files = [{ path: "src/data.ts", status: " M" }, { path: "a.png", status: "A", binary: true }];
  const api = mock({
    "worktree.diff": { files, diff: "truncated", branch: "fix", changedFiles: 3, state: "active" },
    "worktree.fileDiff": { path: files[0].path, patch }
  });
  const review = await loadReview(api.request, worktree);
  assert.equal(review.truncated, true);
  assert.equal(api.calls.length, 1);
  assert.equal((await readFilePatch(api.request, worktree, review.files[1])).binary, true);
  assert.equal((await readFilePatch(api.request, worktree, review.files[0])).rows.length, 9);
  assert.deepEqual(api.calls, [["worktree.diff", { taskId: "t1" }], ["worktree.fileDiff", { taskId: "t1", path: "src/data.ts" }]]);
});

test("iOS review: direct workspace uses working scope and rejects replies for another path", async () => {
  const path = "src/新文件.ts";
  const api = mock({
    "git.changes": { files: [{ status: "??", path }] },
    "git.fileDiff": { path: "other.ts", patch }
  });
  const review = await loadReview(api.request, local);
  await assert.rejects(readFilePatch(api.request, local, review.files[0]), /文件路径/);
  const cwd = local.workspacePath;
  assert.deepEqual(api.calls, [["git.changes", { cwd, scope: "working" }], ["git.fileDiff", { cwd, path, scope: "working" }]]);
});

test("iOS review: older task patches resolve quoted paths, renames, deletions and binary entries without another call", async () => {
  const diff = [
    'diff --git "a/\\346\\226\\207.ts" "b/\\346\\226\\207.ts"',
    '--- "a/\\346\\226\\207.ts"', "+++ /dev/null", "@@ -1 +0,0 @@", "-data",
    "diff --git a/old name b/new name", "similarity index 100%", "rename from old name", "rename to new name",
    "diff --git a/image.png b/image.png", "Binary files a/image.png and b/image.png differ"
  ].join("\n");
  const api = mock({ "worktree.diff": { diff, changedFiles: 3 } });
  const { files } = await loadReview(api.request, worktree);
  assert.deepEqual(files.map(f => f.path), ["文.ts", "new name", "image.png"]);
  assert.equal(files[0].status, "D");
  assert.equal(files[1].oldPath, "old name");
  assert.equal(files[2].binary, true);
  assert.equal((await readFilePatch(api.request, worktree, files[0])).rows[0].text, "data");
  assert.equal(api.calls.length, 1);
});

test("iOS review: legacy workspace keeps status-only entries, with no fallback on denied reads", async () => {
  const denied = mock({ "git.changes": new Error("无权访问") });
  await assert.rejects(loadReview(denied.request, local), /无权访问/);
  assert.equal(denied.calls.length, 1);
  const api = mock({
    "git.changes": Object.assign(new Error("unavailable"), { code: -32004 }),
    "git.status": { files: [{ path: "README", status: "??" }] },
    "git.diff": { diff: patch + "\n\n# 未跟踪文件\nREADME\nnew.txt" }
  });
  const { files } = await loadReview(api.request, local);
  assert.deepEqual(files.map(f => f.path), ["README", "src/data.ts", "new.txt"]);
  assert.equal(files[1].additions, 3);
});

test("iOS review: negative delivery receipts stay failures and discard never rereads the removed tree", async () => {
  const negative = mock({
    "worktree.apply": { applied: false, message: "暂无改动" },
    "worktree.discard": { discarded: false }
  });
  await assert.rejects(deliverReview(negative.request, "a", "apply"), /暂无改动/);
  await assert.rejects(deliverReview(negative.request, "a", "discard"), /未能丢弃/);
  const ok = mock({
    "worktree.apply": { applied: true, message: "已暂存" },
    "worktree.discard": { discarded: true }
  });
  assert.equal(await deliverReview(ok.request, "a", "apply"), "已暂存");
  assert.equal(await deliverReview(ok.request, "b", "discard"), "工作树已丢弃");
  assert.deepEqual(ok.calls, [["worktree.apply", { taskId: "a" }], ["worktree.discard", { taskId: "b" }]]);
});
