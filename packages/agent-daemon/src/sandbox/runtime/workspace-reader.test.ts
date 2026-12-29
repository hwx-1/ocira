import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fileExcerpt, readTextPage } from "./text-page.js";
import { SearchMatcher } from "./search-matcher.js";
import { gitRead, listDirectory, searchWorkspace } from "./workspace-reader.js";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ocira-reader-")); });
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { force: true, recursive: true });
});

it("pages without splitting UTF-8 or CRLF and bounds an oversized first line", async () => {
  const file = path.join(root, "sample");
  const first = "x".repeat(65535);
  const text = first + "\r\n" + "y".repeat(65534) + "汉字\n正文\r\n原样保留\r";
  fs.writeFileSync(file, text);
  const preview = await readTextPage(file, {});
  expect(preview).toMatchObject({ totalLines: 4, endLine: 1, truncated: true });
  expect(preview.content).toHaveLength(30000);
  expect(await readTextPage(file, { startLine: 3, endLine: 4 })).toMatchObject({
    content: "3: 正文\n4: 原样保留\r", startLine: 3, endLine: 4, totalLines: 4, truncated: false
  });
  expect(await readTextPage(file, { startLine: 100 })).toMatchObject({ content: "4: 原样保留\r" });
  fs.writeFileSync(file, "z".repeat(65533) + "\n" + "中文\n");
  expect(await readTextPage(file, { startLine: 2 })).toMatchObject({ content: "2: 中文\n3: " });
  expect(fileExcerpt("abc\r\ndef", {})).toMatchObject({ content: "abc\r\ndef", totalLines: 2 });
});

it("returns deterministic search pages in directory order and declines paths outside the selected directory", async () => {
  fs.mkdirSync(path.join(root, "src"));
  for (let i = 9; i >= 0; i--) fs.writeFileSync(path.join(root, "src", "file" + i + ".ts"), "match");
  const result = await searchWorkspace(root, root, "match", "*.ts");
  expect(result.matches?.split("\n")).toEqual(Array.from({ length: 10 }, (_, i) => "src/file" + i + ".ts:1:match"));
  for (const pattern of ["../*.ts", ":(top)*.ts"]) {
    expect(await searchWorkspace(root, path.join(root, "src"), "match", pattern)).toHaveProperty("error");
  }
  expect(await listDirectory(root, root, 3, 3)).toMatchObject({ count: 3, truncated: true });
});

it("applies file globs relative to the selected directory consistently with Git", async () => {
  const dir = path.join(root, "src");
  fs.mkdirSync(path.join(dir, "nested"), { recursive: true });
  for (const file of ["a1.ts", "a1.tsx", "data1.ts", "a2.ts.ts", "nested/a3.ts"]) {
    fs.writeFileSync(path.join(dir, file), "match");
  }
  const search = async () => Promise.all(["*.ts", "a?.ts", "a*.ts", "nested/*.ts"]
    .map(async pattern => (await searchWorkspace(root, dir, "match", pattern)).matches?.split("\n").sort()));
  const plain = await search();
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  const tracked = await search();
  expect(tracked[1]).toEqual(["src/a1.ts:1:match"]);
  expect(tracked[2]).toEqual(["src/a1.ts:1:match", "src/a2.ts.ts:1:match"]);
  expect(plain).toEqual(tracked);
});

it("limits git tools to a selected subdirectory and never refreshes the index", async () => {
  execFileSync("git", ["init", "-q"], { cwd: root });
  fs.mkdirSync(path.join(root, "sub"));
  const dir = path.join(root, "sub");
  fs.writeFileSync(path.join(root, "outside.txt"), "match");
  fs.writeFileSync(path.join(dir, "inside.txt"), "match");
  execFileSync("git", ["add", "."], { cwd: root });
  const indexPath = path.join(root, ".git/index");
  const before = fs.readFileSync(indexPath);
  vi.stubEnv("GIT_DIR", path.join(root, "different-project"));
  vi.stubEnv("GIT_WORK_TREE", root);
  expect(await gitRead(dir, ["status", "--short", "--", "."])).not.toContain("outside");
  expect(await searchWorkspace(dir, dir, "match")).toMatchObject({ matches: "inside.txt:1:match" });
  expect(fs.readFileSync(indexPath)).toEqual(before);
});

it("stops before I/O when a pending request is cancelled", async () => {
  const signal = AbortSignal.abort();
  const jobs = [listDirectory(root, root, 2, 100, signal), searchWorkspace(root, root, "x", undefined, signal),
    gitRead(root, ["status"], signal), readTextPage(path.join(root, "missing"), {}, signal)];
  expect(await Promise.allSettled(jobs)).toEqual(jobs.map(() =>
    expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ name: "AbortError" }) })));
});

it("keeps regex and literal fallback searches independent and matches multiple worker pages in order", async () => {
  for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(root, "a" + i + ".ts"), "one\nmatch-" + i + "\n[");
  const pages = await Promise.all([
    searchWorkspace(root, root, "^match-[13579]$", "a?.ts"),
    searchWorkspace(root, root, "match-4"),
    searchWorkspace(root, root, "[", "a5.*")
  ]);
  expect(pages[0].matches?.split("\n")).toEqual([1, 3, 5, 7, 9].map(i => "a" + i + ".ts:2:match-" + i));
  expect(pages[1].matches).toBe("a4.ts:2:match-4");
  expect(pages[2].matches).toBe("a5.ts:3:[");
});

it("stops a search worker on cancellation without affecting another search", async () => {
  const matcher = new SearchMatcher("^match$");
  const stop = new AbortController();
  try {
    const page = { files: [{ path: "a", text: "match" }], remaining: 1 };
    const work = matcher.scan(page, stop.signal);
    stop.abort();
    await expect(work).rejects.toMatchObject({ name: "AbortError" });
    expect(await new SearchMatcher("match").scan(page)).toEqual(["a:1:match"]);
  } finally { await matcher.close(); }
});

it("starts the file-based search worker when the host reads JavaScript from stdin", () => {
  const moduleUrl = new URL("./search-matcher.ts", import.meta.url).href;
  const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-"], {
    encoding: "utf8", timeout: 8000,
    input: `
      import { SearchMatcher } from ${JSON.stringify(moduleUrl)};
      const matcher = new SearchMatcher("^ok$");
      try {
        const rows = await matcher.scan({ files: [{ path: "log", text: "ok" }], remaining: 1 });
        process.stdout.write(rows.join(""));
      } finally { await matcher.close(); }
    `
  });
  expect(output).toBe("log:1:ok");
}, 10000);
