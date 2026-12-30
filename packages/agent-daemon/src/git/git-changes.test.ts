import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  commitDraftDiff,
  prCreate,
  gitChanges,
  gitReviewTargets,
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

describe("review ranges", () => {
  it("refreshes reviews for equal-size edits without invalidating unchanged files or the index", () => {
    write("tracked.txt", "one\nred\n");
    write("delete.txt", "unrelated\n");
    git("add", "-A");
    const version = (scope: "working" | "staged" | "unstaged", name = "tracked.txt") =>
      gitChanges(repo, { scope }).files.find(f => f.path === name)?.reviewVersion;
    const first = version("working");
    const staged = version("staged");
    const other = version("working", "delete.txt");
    expect(first).toBeTruthy();
    expect(staged).toBeTruthy();
    write("tracked.txt", "one\nsky\n");
    const changed = version("working");
    expect(changed).not.toEqual(first);
    expect(version("staged")).toEqual(staged);
    const loose = version("unstaged");
    write("tracked.txt", "one\nsea\n");
    fs.utimesSync(path.join(repo, "tracked.txt"), new Date(2000), new Date(2000));
    expect(version("unstaged")).not.toEqual(loose);
    const latest = version("working");
    expect(latest).not.toEqual(changed);
    expect(version("working")).toEqual(latest);
    git("add", "tracked.txt");
    expect(version("staged")).not.toEqual(staged);
    expect(version("working", "delete.txt")).toEqual(other);
  });

  it("keeps raw names with a colon, tab or line break separate from rename statistics", () => {
    const name = ":header\tfirst\nlast\t";
    git("mv", "old name.txt", name);
    write("tracked.txt", "one\nnew\n");
    git("add", "tracked.txt");
    const { files } = gitChanges(repo, { scope: "staged" });
    expect(files.find(f => f.path === name)).toMatchObject({ oldPath: "old name.txt", additions: 0, deletions: 0 });
    expect(files.find(f => f.path === "tracked.txt")).toMatchObject({ additions: 1, deletions: 1 });
    expect(files.every(f => !!f.reviewVersion)).toBe(true);
  });

  it("keeps the index separate from later edits and new files", () => {
    write("tracked.txt", "one\nindex\n");
    write("delete.txt", "index only\n");
    git("add", "-A");
    write("tracked.txt", "one\non disk\n");
    write("loose.txt", "new\n");
    const staged = gitChanges(repo, { scope: "staged" });
    const loose = gitChanges(repo, { scope: "unstaged" });
    expect(staged.files.map(f => f.path).sort()).toEqual(["delete.txt", "tracked.txt"]);
    expect(loose.files.map(f => f.path).sort()).toEqual(["loose.txt", "tracked.txt"]);
    expect(loose).toMatchObject({ totalAdditions: 2, totalDeletions: 1 });
    expect(gitFileDiff(repo, { path: "tracked.txt", scope: "unstaged" })).toMatchObject({
      oldText: "one\nindex\n", newText: "one\non disk\n", patch: expect.stringContaining("-index")
    });
    git("mv", "old name.txt", "new name.txt");
    write("new name.txt", "renamed then edited\n");
    expect(gitFileDiff(repo, { path: "new name.txt", scope: "unstaged" })).toMatchObject({
      oldText: "rename me\n", newText: "renamed then edited\n"
    });
  });
  it("compares immutable commits, including the initial commit, without consuming local edits", () => {
    const first = git("rev-parse", "HEAD");
    const initial = gitChanges(repo, { scope: "commit", headRef: first });
    expect(initial.files).toHaveLength(3);
    expect(gitFileDiff(repo, { path: "tracked.txt", scope: "commit", headRef: first })).toMatchObject({
      oldText: "", newText: "one\ntwo\n"
    });
    git("branch", "review-base");
    write("tracked.txt", "changed\n");
    git("commit", "-qam", "change one file");
    const selection = gitReviewTargets(repo);
    expect(selection.branches.map(f => f.name)).toContain("review-base");
    expect(selection.commits.map(c => c.subject)).toEqual(["change one file", "initial"]);
    const list = gitChanges(repo, { scope: "branch", headRef: "HEAD", baseRef: "refs/heads/review-base" });
    expect(list.files.map(f => f.path)).toEqual(["tracked.txt"]);
    expect(list).toMatchObject({ totalAdditions: 1, totalDeletions: 2, baseRef: first, headRef: selection.commits[0].sha });
    git("branch", "-f", "review-base", "HEAD");
    write("tracked.txt", "personal\n");
    write("loose.txt", "new\n");
    expect(gitFileDiff(repo, { scope: "branch", path: "tracked.txt", baseRef: list.baseRef, headRef: list.headRef }))
      .toMatchObject({ oldText: "one\ntwo\n", newText: "changed\n" });
    expect(gitChanges(repo, { scope: "commit", headRef: list.headRef }).files).toHaveLength(1);
    expect(() => gitChanges(repo, { scope: "commit", headRef: "HEAD~" })).toThrow();
    expect(() => gitChanges(repo, { scope: "branch", baseRef: "--stat" })).toThrow();
    expect(read("tracked.txt")).toBe("personal\n");
  });
});

describe("git changes", () => {
  it("protects staged descendants even after the new directory has gone from disk", () => {
    git("rm", "-q", "delete.txt");
    write("delete.txt/pending.txt", "only staged copy\n");
    git("add", "delete.txt/pending.txt");
    fs.unlinkSync(path.join(repo, "delete.txt/pending.txt"));
    fs.rmdirSync(path.join(repo, "delete.txt"));
    const index = git("write-tree");
    expect(() => gitDiscard(repo, { paths: ["delete.txt"] })).toThrow();
    expect(git("write-tree")).toBe(index);
    expect(git("show", ":delete.txt/pending.txt")).toBe("only staged copy");
  }, 20_000);

  it("does not confuse a staged deletion with a new untracked file of the same name", () => {
    git("rm", "-q", "delete.txt");
    write("delete.txt", "personal\n");
    expect(() => gitDiscard(repo, { paths: ["delete.txt"] })).toThrow();
    expect(read("delete.txt")).toBe("personal\n");
    expect(git("diff", "--cached", "--name-only")).toBe("delete.txt");
  }, 20_000);

  it("refuses to discard an obsolete file selection that now names a directory", () => {
    write("notes/one.txt", "original\n");
    git("add", "notes");
    git("commit", "-qm", "notes");
    write("notes/one.txt", "private edit\n");
    write("tracked.txt", "also edited\n");
    expect(() => gitDiscard(repo, { paths: ["tracked.txt", "notes"] })).toThrow();
    expect(read("tracked.txt")).toBe("also edited\n");
    expect(read("notes/one.txt")).toBe("private edit\n");
    expect(gitFileDiff(repo, { path: "notes" }).patch).toBe("");
  }, 20_000);

  it("does not restore a whole directory of staged deletions by a stale file path", () => {
    write("notes/one.txt", "original\n");
    git("add", "notes");
    git("commit", "-qm", "notes");
    git("rm", "-q", "notes/one.txt");
    expect(() => gitDiscard(repo, { paths: ["notes"] })).toThrow();
    expect(git("diff", "--cached", "--name-only")).toBe("notes/one.txt");
    expect(fs.existsSync(path.join(repo, "notes/one.txt"))).toBe(false);
  }, 20_000);

  it("preserves a new file at the original name when discarding a rename", () => {
    git("mv", "old name.txt", "renamed.txt");
    write("old name.txt", "new notes\n");
    const index = git("write-tree");
    expect(() => gitDiscard(repo, { paths: ["renamed.txt"] })).toThrow();
    expect(read("old name.txt")).toBe("new notes\n");
    expect(read("renamed.txt").trimEnd()).toBe("rename me");
    expect(git("write-tree")).toBe(index);
  }, 20_000);

  it("checks ignored replacement files before restoring staged deletions", () => {
    git("rm", "-q", "delete.txt");
    write("delete.txt", "scratch\n");
    write(".git/info/exclude", "delete.txt\n");
    expect(() => gitDiscard(repo, { paths: ["delete.txt"] })).toThrow();
    expect(read("delete.txt")).toBe("scratch\n");
    expect(git("diff", "--cached", "--name-only")).toBe("delete.txt");
  }, 20_000);

  it("does not overwrite a directory that replaced a deleted file, even for discard all", () => {
    git("rm", "-q", "delete.txt");
    write("delete.txt/notes.txt", "unsaved\n");
    write("tracked.txt", "personal\n");
    expect(() => gitDiscard(repo, { all: true })).toThrow();
    expect(read("delete.txt/notes.txt")).toBe("unsaved\n");
    expect(read("tracked.txt")).toBe("personal\n");
    expect(git("diff", "--cached", "--name-only")).toBe("delete.txt");
  }, 20_000);

  it("does not overwrite a parent file to restore a deleted descendant", () => {
    write("notes/one.txt", "original\n");
    git("add", "notes");
    git("commit", "-qm", "notes");
    git("rm", "-q", "notes/one.txt");
    write("notes", "private edit\n");
    expect(() => gitDiscard(repo, { paths: ["notes/one.txt"] })).toThrow();
    expect(read("notes")).toBe("private edit\n");
    expect(git("diff", "--cached", "--name-only")).toBe("notes/one.txt");
  }, 20_000);

  it("still restores ordinary renames and staged deletions in one request", () => {
    git("mv", "old name.txt", "renamed.txt");
    git("rm", "-q", "delete.txt");
    gitDiscard(repo, { paths: ["renamed.txt", "delete.txt"] });
    expect(read("old name.txt").trimEnd()).toBe("rename me");
    expect(read("delete.txt").trimEnd()).toBe("delete me");
    expect(fs.existsSync(path.join(repo, "renamed.txt"))).toBe(false);
    expect(git("status", "--porcelain")).toBe("");
  }, 20_000);

  it("reports only the index when a staged file is edited again", () => {
    write("tracked.txt", "one\ntwo\nstaged\n");
    git("add", "tracked.txt");
    write("tracked.txt", "one\ntwo\nstaged\nlocal only\n");
    write("untracked.txt", "not in the index\n");
    expect(git("diff", "--cached", "--numstat", "--", "tracked.txt")).toBe("1\t0\ttracked.txt");
    const staged = gitChanges(repo, { scope: "staged" });
    expect(staged).toMatchObject({ totalAdditions: 1, totalDeletions: 0 });
    expect(staged.files).toHaveLength(1);
    expect(staged.files[0]).toMatchObject({ path: "tracked.txt", staged: true, unstaged: true, additions: 1 });
    const index = gitFileDiff(repo, { path: "tracked.txt", scope: "staged" });
    expect(index).toMatchObject({ additions: 1, deletions: 0 });
    expect(index.newText).toContain("staged");
    expect(index.patch).not.toContain("local only");
    expect(gitFileDiff(repo, { path: "tracked.txt" })).toMatchObject({ additions: 2, deletions: 0 });
    expect(gitChanges(repo)).toMatchObject({ totalAdditions: 3, totalDeletions: 0 });
  }, 20_000);

  it("ignores worktree binary content when reviewing a text change in the index", () => {
    write("tracked.txt", "staged text\n");
    git("add", "tracked.txt");
    fs.writeFileSync(path.join(repo, "tracked.txt"), Buffer.from([0, 1, 2]));
    const diff = gitFileDiff(repo, { path: "tracked.txt", scope: "staged" });
    expect(diff).toMatchObject({ additions: 1, deletions: 2, binary: false });
    expect(diff.patch).toContain("+staged text");
    expect(gitFileDiff(repo, { path: "tracked.txt" }).binary).toBe(true);
  }, 20_000);

  it("keeps the old name when reviewing a rename already committed since the base", () => {
    const baseRef = git("rev-parse", "HEAD");
    git("mv", "old name.txt", "renamed.txt");
    git("commit", "-qm", "rename");
    const diff = gitFileDiff(repo, { path: "renamed.txt", scope: "base", baseRef });
    expect(diff).toMatchObject({ oldPath: "old name.txt", additions: 0, deletions: 0 });
    expect(diff.oldText.trim()).toBe("rename me");
    expect(diff.patch).toContain("rename from old name.txt");
  }, 20_000);

  it("reports no staged changes for a path only modified on disk", () => {
    write("tracked.txt", "only on disk\n");
    const file = gitFileDiff(repo, { path: "tracked.txt", scope: "staged" });
    expect(file).toMatchObject({ patch: "", additions: 0, deletions: 0 });
    expect(file.oldText).toBe(file.newText);
    expect(gitChanges(repo, { scope: "staged" }).files).toHaveLength(0);
  }, 20_000);

  it("treats pathspec characters literally in file previews", () => {
    write("[x].txt", "brackets\n");
    write("x.txt", "other\n");
    git("add", ".");
    git("commit", "-qm", "names");
    write("[x].txt", "requested\n");
    write("x.txt", "other edit\n");
    const file = gitFileDiff(repo, { path: "[x].txt" });
    expect(file.patch).toContain("+requested");
    expect(file.patch).not.toContain("other edit");
  }, 20_000);

  it.each(["stage", "unstage", "discard"] as const)("limits %s to the selected literal path", action => {
    write("[x].txt", "requested\n");
    write("x.txt", "sibling\n");
    git("add", ".");
    git("commit", "-qm", "literal filenames");
    write("[x].txt", "requested edit\n");
    write("x.txt", "sibling edit\n");
    const input = { paths: ["[x].txt"] };
    if (action === "stage") gitStage(repo, input);
    if (action === "unstage") {
      git("add", ".");
      gitUnstage(repo, input);
    }
    if (action === "discard") gitDiscard(repo, input);
    expect(read("x.txt")).toBe("sibling edit\n");
    expect(read("[x].txt").trim()).toBe(action === "discard" ? "requested" : "requested edit");
    const expectedIndex = action === "stage" ? "[x].txt" : action === "unstage" ? "x.txt" : "";
    expect(git("diff", "--cached", "--name-only")).toBe(expectedIndex);
  }, 20_000);

  it("keeps staged and working counts separate before the first commit", () => {
    const cwd = path.join(repo, "unborn");
    fs.mkdirSync(cwd);
    const file = path.join(cwd, "new.txt");
    git("-C", cwd, "init", "-q");
    fs.writeFileSync(file, "first\n");
    git("-C", cwd, "add", "new.txt");
    fs.appendFileSync(file, "next\n");
    expect(gitChanges(cwd, { scope: "staged" }).totalAdditions).toBe(1);
    expect(gitFileDiff(cwd, { path: "new.txt", scope: "staged" })).toMatchObject({ additions: 1, deletions: 0 });
    expect(gitChanges(cwd).totalAdditions).toBe(2);
    expect(gitFileDiff(cwd, { path: "new.txt" })).toMatchObject({ additions: 2, deletions: 0 });
  }, 20_000);

  it("does not read unrelated untracked files to preview one change", () => {
    write("tracked.txt", "pending\n");
    write("unrelated local file.txt", "not in the patch\n");
    const reads = vi.spyOn(fs, "readFileSync");
    try {
      const file = gitFileDiff(repo, { path: "tracked.txt" });
      expect(file.patch).toContain("+pending");
      expect(reads.mock.calls.some(([file]) => String(file).endsWith("unrelated local file.txt"))).toBe(false);
    } finally {
      reads.mockRestore();
    }
  }, 20_000);

  it("checks the size limit before loading an oversized worktree file", () => {
    write("big.txt", "z".repeat(1_100_000));
    const reads = vi.spyOn(fs, "readFileSync");
    try {
      expect(gitFileDiff(repo, { path: "big.txt" })).toMatchObject({ truncated: true, newText: "", patch: "" });
      expect(reads.mock.calls.some(([file]) => String(file).endsWith("big.txt"))).toBe(false);
    } finally {
      reads.mockRestore();
    }
  }, 20_000);

  it("rejects a file selection that normalizes to the repository root", () => {
    write("tracked.txt", "local edit\n");
    expect(() => gitStage(repo, { paths: ["folder/../"] })).toThrow();
    expect(git("diff", "--cached", "--name-only")).toBe("");
  }, 20_000);

  it("marks an oversized staged blob as truncated even beyond the Git output buffer", () => {
    write("big.bin", "");
    fs.truncateSync(path.join(repo, "big.bin"), 33 * 1024 * 1024);
    git("add", "big.bin");
    expect(gitFileDiff(repo, { path: "big.bin", scope: "staged" })).toMatchObject({
      truncated: true, newText: "", patch: ""
    });
  }, 20_000);

  function withLinkedDirectory(check: (child: string) => void) {
    const child = path.join(repo, "child");
    fs.mkdirSync(child);
    git("-C", child, "init", "-q");
    write("sibling/example.txt", "unrelated\n");
    const link = path.join(child, "linked");
    fs.symlinkSync(path.join(repo, "sibling"), link, process.platform === "win32" ? "junction" : "dir");
    try {
      check(child);
    } finally {
      fs.unlinkSync(link);
    }
  }

  it("does not follow a directory link outside the selected repository for a preview", () => {
    withLinkedDirectory(child => {
      const preview = gitFileDiff(child, { path: "linked/example.txt" });
      expect(preview).toMatchObject({ newText: "", patch: "" });
    });
  }, 20_000);

  it("refuses file operations through a linked parent directory", () => {
    withLinkedDirectory(child => {
      const input = { paths: ["linked/example.txt"] };
      for (const operation of [gitStage, gitUnstage, gitDiscard]) {
        expect(() => operation(child, input)).toThrow(/链接/);
      }
      expect(read("sibling/example.txt")).toBe("unrelated\n");
    });
  }, 20_000);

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

describe("review mutation guards", () => {
  const version = (path: string) => gitFileDiff(repo, { scope: "working", path }).discardVersion!;
  it.each(["tracked.txt", "new.txt"] as const)("protects later edits of %s even when counts and size are unchanged", file => {
    write(file, "alpha\n");
    const input = { paths: [file], expectedVersion: version(file) };
    expect(input.expectedVersion).toBeTruthy();
    write(file, "bravo\n");
    expect(() => gitDiscard(repo, input)).toThrow("已改变");
    expect(read(file)).toBe("bravo\n");
    gitDiscard(repo, { paths: [file], expectedVersion: version(file) });
    if (file === "new.txt") expect(fs.existsSync(path.join(repo, file))).toBe(false);
    else expect(read(file)).toBe("one\ntwo\n");
  });
  it("handles staged versions independently from working text and binds approval to a single path", () => {
    const file = "tracked.txt";
    write(file, "stage one\n"); git("add", file);
    write(file, "local\n");
    const input = { paths: [file], expectedVersion: version(file) };
    write(file, "stage two\n"); git("add", file); write(file, "local\n");
    expect(() => gitDiscard(repo, input)).toThrow("已改变");
    expect(git("show", ":" + file)).toBe("stage two");
    expect(read(file)).toBe("local\n");
    const fresh = version(file);
    write("other.txt", "unrelated\n");
    expect(() => gitDiscard(repo, { all: true, expectedVersion: fresh })).toThrow("已改变");
    expect(() => gitDiscard(repo, { paths: ["other.txt"], expectedVersion: fresh })).toThrow("已改变");
    git("commit", "--allow-empty", "--only", "-qm", "other baseline");
    expect(() => gitDiscard(repo, { paths: [file], expectedVersion: fresh })).toThrow("已改变");
    expect(read("other.txt")).toBe("unrelated\n");
  });
  it("unstages both names of a rename while retaining the working file", () => {
    git("mv", "old name.txt", "renamed.txt");
    write("other.txt", "staged\n"); git("add", "other.txt");
    gitUnstage(repo, { paths: ["renamed.txt"] });
    expect(git("diff", "--cached", "--name-only")).toBe("other.txt");
    expect(read("renamed.txt")).toEqual("rename me\n");
  });
  it("does not stage or unstage a directory when a requested file is replaced with nested contents", () => {
    write("dir/nested.txt", "private\n");
    expect(() => gitStage(repo, { paths: ["dir"] })).toThrow();
    git("add", "dir/nested.txt");
    expect(() => gitUnstage(repo, { paths: ["dir"] })).toThrow();
    expect(git("diff", "--cached", "--name-only")).toBe("dir/nested.txt");
  });
});

it("起草说明只读取勾选的差异，新文件仅显示名称，拒绝目录和敏感文件", () => {
  write("tracked.txt", "chosen diff\n");
  write("old name.txt", "other work\n");
  git("add", "old name.txt");
  write("test/new*.ts", "private draft");
  write("test/new2.ts", "unselected");
  write(".env", "sensitive");
  const diff = commitDraftDiff(repo, ["tracked.txt", "test/new*.ts"]);
  expect(diff).toContain("chosen diff");
  expect(diff).toContain("test/new*.ts");
  expect(diff).not.toMatch(/other work|private draft|unselected|new2.ts|sensitive/);
  for (const name of ["test", ".env", "gone"]) expect(() => commitDraftDiff(repo, [name])).toThrow();
  expect(() => commitDraftDiff(repo, [])).toThrow();
});

it("PR 预览发生变化，在调用外部 CLI 前停止", () => {
  expect(() => prCreate(repo, { title: "test", body: "", expectedVersion: "stale" })).toThrow("重新核对");
});
