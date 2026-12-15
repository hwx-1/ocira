import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { worktreeSourceRoot } from "./git-worktree.js";

let tmpBase: string;
let repo: string;
let worktree: string;
let plainDir: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-worktree-src-"));
  repo = path.join(tmpBase, "repo");
  worktree = path.join(tmpBase, "wt-task");
  plainDir = path.join(tmpBase, "plain");
  for (const dir of [repo, plainDir]) fs.mkdirSync(dir, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "worktree", "add", "-b", "myagent/task_x", worktree, "HEAD");
  fs.mkdirSync(path.join(worktree, "sub"), { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmpBase, { recursive: true, force: true });
});

describe("worktreeSourceRoot", () => {
  it("工作树内（含子目录）解析到主工作区", () => {
    expect(worktreeSourceRoot(worktree)).toBe(fs.realpathSync(repo));
    expect(worktreeSourceRoot(path.join(worktree, "sub"))).toBe(fs.realpathSync(repo));
  });

  it("主工作区与非 Git 目录不作为参考根暴露", () => {
    expect(worktreeSourceRoot(repo)).toBeUndefined();
    expect(worktreeSourceRoot(plainDir)).toBeUndefined();
    expect(worktreeSourceRoot(path.join(tmpBase, "missing"))).toBeUndefined();
  });
});
