import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  gitChanges,
  gitDiscard,
  gitFileDiff,
  gitStage,
  gitStatus,
  gitUnstage,
  normalizeRepoPath
} from "./integration.js";

let repo = "";

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function write(rel: string, content: string): void {
  const target = path.join(repo, ...rel.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function read(rel: string): string {
  return fs.readFileSync(path.join(repo, ...rel.split("/")), "utf8");
}

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-git-changes-"));
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  write("tracked.txt", "one\ntwo\n");
  write("delete.txt", "delete me\n");
  write("old name.txt", "rename me\n");
  git("add", ".");
  git("commit", "-qm", "initial");
});

afterEach(() => {
  if (repo.startsWith(os.tmpdir()) && path.basename(repo).startsWith("myagent-git-changes-")) {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

describe("git changes", () => {
  it("parses staged, unstaged, untracked, rename and delete paths with stats", () => {
    write("tracked.txt", "staged change\n");
    git("add", "tracked.txt");
    write("tracked.txt", "staged change\nunstaged change\n");
    write("untracked 中文.txt", "new\nfile\n");
    git("rm", "-q", "delete.txt");
    git("mv", "old name.txt", "renamed.txt");
    write("renamed.txt", "rename me\nplus\n");

    const status = gitStatus(repo);
    expect(status.branch).not.toBe("");
    expect(status.files.length).toBe(4);

    const tracked = status.files.find((file) => file.path === "tracked.txt");
    expect(tracked?.staged).toBe(true);
    expect(tracked?.unstaged).toBe(true);
    expect(tracked?.additions).toBeGreaterThan(0);

    const untracked = status.files.find((file) => file.path === "untracked 中文.txt");
    expect(untracked?.untracked).toBe(true);
    expect(untracked?.additions).toBe(2);

    const renamed = status.files.find((file) => file.path === "renamed.txt");
    expect(renamed?.oldPath).toBe("old name.txt");
    expect(renamed?.indexStatus).toBe("R");

    const deleted = status.files.find((file) => file.path === "delete.txt");
    expect(deleted?.indexStatus).toBe("D");

    const changes = gitChanges(repo, { scope: "working" });
    expect(changes.totalAdditions).toBeGreaterThan(0);
    expect(changes.files.some((file) => file.path === "tracked.txt")).toBe(true);
  });

  it("reads one file old/new text and patch", () => {
    write("tracked.txt", "one\nchanged\nthree\n");
    const diff = gitFileDiff(repo, { path: "tracked.txt", scope: "working" });
    expect(diff.oldText).toContain("two");
    expect(diff.newText).toContain("changed");
    expect(diff.patch).toContain("-two");
    expect(diff.patch).toContain("+changed");
    expect(diff.additions).toBeGreaterThan(0);
    expect(diff.oldLineCount).toBe(2);
    expect(diff.newLineCount).toBe(3);
  });

  it("supports base scope including uncommitted changes", () => {
    write("tracked.txt", "base comparison\n");
    write("base-new.txt", "inside base diff\n");
    const changes = gitChanges(repo, { scope: "base", baseRef: "HEAD" });
    expect(changes.scope).toBe("base");
    expect(changes.files.some((file) => file.path === "tracked.txt")).toBe(true);
    expect(changes.files.some((file) => file.path === "base-new.txt")).toBe(true);

    const file = gitFileDiff(repo, { path: "base-new.txt", scope: "base", baseRef: "HEAD" });
    expect(file.newText).toContain("inside base diff");
    expect(file.patch.length).toBeGreaterThan(0);
  });

  it.each(["lf", "crlf"])("stage/unstage/discard only affects requested paths (eol=%s)", (eol) => {
    // Assert the exact checkout bytes requested by this repository, independent of the host's core.autocrlf.
    write(".git/info/attributes", "tracked.txt text eol=" + eol + "\n");
    write("tracked.txt", "discard this\n");
    write("delete.txt", "keep this modification for now\n");
    const staged = gitStage(repo, { paths: ["tracked.txt"] });
    expect(staged.status.files.find((f) => f.path === "tracked.txt")?.staged).toBe(true);

    const unstaged = gitUnstage(repo, { paths: ["tracked.txt"] });
    expect(unstaged.status.files.find((f) => f.path === "tracked.txt")?.staged).toBe(false);

    const discarded = gitDiscard(repo, { paths: ["tracked.txt"] });
    expect(discarded.ok).toBe(true);
    expect(read("tracked.txt")).toBe(eol === "crlf" ? "one\r\ntwo\r\n" : "one\ntwo\n");
    expect(git("status", "--porcelain", "--", "tracked.txt")).toBe("");
    expect(read("delete.txt")).toBe("keep this modification for now\n");

    write("scratch.txt", "untracked\n");
    gitDiscard(repo, { paths: ["scratch.txt"] });
    expect(fs.existsSync(path.join(repo, "scratch.txt"))).toBe(false);
  }, 20_000);

  it("rejects path escape and reports binary or oversized files", () => {
    expect(() => normalizeRepoPath("../outside.txt")).toThrow();
    expect(() => normalizeRepoPath("/etc/passwd")).toThrow();
    expect(() => gitFileDiff(repo, { path: "../outside.txt" })).toThrow();

    write("binary.dat", "");
    fs.writeFileSync(path.join(repo, "binary.dat"), Buffer.from([0, 1, 2, 3]));
    const binary = gitFileDiff(repo, { path: "binary.dat" });
    expect(binary.binary).toBe(true);

    write("large.txt", "x".repeat(1_100_000));
    const large = gitFileDiff(repo, { path: "large.txt" });
    expect(large.truncated).toBe(true);
    expect(large.newText).toBe("");
  });
});
