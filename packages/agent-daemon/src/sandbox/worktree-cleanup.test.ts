import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../system/settings.js", () => ({ engineSettings: { get: () => ({}) } }));
import { listWorktrees, removeWorktreeDir } from "./git-worktree.js";

const roots: string[] = [];
const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-worktree-cleanup-"));
  roots.push(root);
  const main = path.join(root, "main");
  const worktree = path.join(root, "managed");
  fs.mkdirSync(main);
  git(main, ["init", "-q"]);
  fs.writeFileSync(path.join(main, "tracked.txt"), "original\n");
  git(main, ["add", "tracked.txt"]);
  git(main, ["-c", "user.name=Ocira Test", "-c", "user.email=fixture@invalid", "commit", "-qm", "fixture"]);
  git(main, ["worktree", "add", "-qb", "fixture-task", worktree]);
  return { main, worktree };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
describe("non-forced cleanup, using temporary Git repositories", () => {
  it.each(["tracked.txt", "untracked.txt"])("keeps a worktree containing local data in %s", (name) => {
    const { main, worktree } = repo();
    fs.writeFileSync(path.join(worktree, name), "must be retained\n");
    expect(() => removeWorktreeDir(main, worktree)).toThrow();
    expect(fs.readFileSync(path.join(worktree, name), "utf8")).toContain("must be retained");
    expect(listWorktrees(main).some((item) => item.branch === "fixture-task")).toBe(true);
  });
  it("may remove a clean task directory without removing its branch or main tree", () => {
    const { main, worktree } = repo();
    expect(removeWorktreeDir(main, worktree)).toBe(true);
    expect(fs.existsSync(worktree)).toBe(false);
    expect(git(main, ["branch", "--list", "fixture-task"]).toString()).toContain("fixture-task");
    expect(fs.existsSync(path.join(main, "tracked.txt"))).toBe(true);
  });
});
