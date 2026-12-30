import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startTurnReview, turnChanges, turnFileDiff } from "./turn-review.js";

let cwd: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const write = (name: string, value: string) => fs.writeFileSync(path.join(cwd, name), value);
const identity = { owner: "local", taskId: "task", turnId: "attempt", round: 2 };

beforeEach(() => {
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ocira-turn-")));
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  write("file name.txt", "original\n");
  write("to-remove", "remove me\n");
  git("add", ".");
  git("commit", "-qm", "initial");
});
afterEach(() => { fs.rmSync(cwd, { recursive: true, force: true }); });

describe("local completed turn", () => {
  it("reports only changes during the turn, without staging, stashing or following later edits", async () => {
    write("file name.txt", "local\n");
    git("add", "file name.txt");
    write("file name.txt", "local\nunsaved\n");
    write("other", "untouched\n");
    const finish = await startTurnReview(cwd, new AbortController().signal);
    expect(finish).toBeTypeOf("function");
    write("file name.txt", "local\nunsaved\nadded\n");
    write("新增.txt", "hello\n");
    fs.unlinkSync(path.join(cwd, "to-remove"));
    await finish!(identity);
    write("file name.txt", "later\n");
    const input = { ...identity, cwd };
    const list = await turnChanges(input);
    expect(list).toMatchObject({ round: 2, totalAdditions: 2, totalDeletions: 1 });
    expect(list.files.map(f => f.path)).toEqual(["file name.txt", "to-remove", "新增.txt"]);
    expect(await turnFileDiff(input, "file name.txt")).toMatchObject({
      oldText: "local\nunsaved\n", newText: "local\nunsaved\nadded\n",
      patch: expect.stringContaining("+added")
    });
    expect(git("show", ":file name.txt")).toBe("local");
    expect(git("stash", "list")).toBe("");
    expect(git("rev-list", "--count", "HEAD")).toBe("1");
    for (const mismatch of [{ owner: "other" }, { taskId: "other" }, { turnId: "stale" }, { cwd: cwd + "/sibling" }]) {
      await expect(turnChanges({ ...input, ...mismatch })).rejects.toThrow();
    }
    await expect(turnFileDiff(input, "../other")).rejects.toThrow();
    await expect(turnFileDiff(input, "other")).rejects.toThrow();
  });

  it("includes changes committed within a round and invalidates the earlier attempt", async () => {
    const finish = await startTurnReview(cwd, new AbortController().signal);
    write("file name.txt", "committed\n");
    git("commit", "-qam", "inside");
    await finish!({ ...identity, turnId: "second" });
    const input = { ...identity, cwd, turnId: "second" };
    expect((await turnChanges(input)).files).toHaveLength(1);
    expect((await turnFileDiff(input, "file name.txt")).newText).toBe("committed\n");
    const again = await startTurnReview(cwd, new AbortController().signal);
    await again!({ ...identity, turnId: "third" });
    expect((await turnChanges({ ...input, turnId: "third" })).files).toEqual([]);
    await expect(turnChanges(input)).rejects.toThrow();
  });

  it("does not traverse parent repos, run filters or block an aborted task", async () => {
    const child = path.join(cwd, "subdirectory");
    fs.mkdirSync(child);
    expect(await startTurnReview(child, new AbortController().signal)).toBeUndefined();
    expect(await startTurnReview(cwd, AbortSignal.abort())).toBeUndefined();
    git("config", "filter.side.clean", "touch triggered");
    write(".gitattributes", "* filter=side\n");
    expect(await startTurnReview(cwd, new AbortController().signal)).toBeUndefined();
    expect(fs.existsSync(path.join(cwd, "triggered"))).toBe(false);
  });
});
