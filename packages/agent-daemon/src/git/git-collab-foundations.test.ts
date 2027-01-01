import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GIT_COLLAB_ERROR_CODES,
  canReconcileOpState,
  canTransitionOpState,
  type GitWorktreeView
} from "@myagent/protocol-sdk";
import { classifyGitError, GitCollabError, assertSafeGitArgs, sanitizeGitDetail } from "./errors.js";
import { runGit, runGitResult } from "./exec.js";
import { detectGitCapabilities } from "./capabilities.js";
import { identifyRepository, repoIdFromCommonDir, resolveIsolation, resolveRepository } from "./repository.js";
import {
  assertIsRegisteredWorktree,
  assertPathsInsideWorktree,
  normalizeCollabPath,
  normalizeCollabPaths,
  resolvePathInsideWorktree
} from "./path-guard.js";
import { discoverWorktrees, listWorktreesDetailed, parseWorktreeListPorcelain, readWorktreeStatusSnapshot } from "./worktrees.js";
import {
  GIT_LOCK_RETRY_DELAY_MS,
  heldLockCount,
  isLockHeld,
  repoLockKey,
  retryGitLock,
  withRepoAndWorktreeLock,
  withRepoLock,
  withWorktreeLock,
  worktreeLockKey
} from "./lock.js";
import {
  assertNotInternalBranch,
  assertTaskNotBlocking,
  buildTaskBranchMap,
  isValidBranchName,
  renderTaskBranch,
  taskForWorktree,
  taskIdForBranch,
  tempIntegrationBranch,
  tempIntegrationWorktreePath
} from "./task-branch-map.js";
import {
  InMemoryOperationJournal,
  abortOperation,
  assertReconcilable,
  beginExecution,
  buildReceipt,
  computePlanId,
  computeSecondConfirmToken,
  computeTargetKey,
  finalizeOperation,
  recordTargetResult,
  verifySecondConfirmToken
} from "./operation-journal.js";
import { gitCommit } from "./integration.js";
import { listWorktrees as legacyListWorktrees } from "../sandbox/git-worktree.js";

let root = "";
let mainRepo = "";
let sharedWorktree = "";
let spacedRepo = "";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" }
  }).trim();
}

function writeFile(cwd: string, rel: string, content: string): void {
  const target = path.join(cwd, ...rel.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function initRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test User");
  writeFile(dir, "README.md", "hello\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "initial");
  return dir;
}

const real = (target: string) => fs.realpathSync.native(target);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-git-collab-"));
  mainRepo = initRepo(path.join(root, "main repo"));
  spacedRepo = path.join(root, "spaced root", "second clone");
  fs.mkdirSync(path.dirname(spacedRepo), { recursive: true });
  git(root, "clone", "-q", mainRepo, spacedRepo);
  sharedWorktree = path.join(root, "shared worktree", "task-1");
  git(mainRepo, "worktree", "add", "-q", "-b", "myagent/task-1", sharedWorktree, "HEAD");
});

afterEach(() => {
  if (root.startsWith(os.tmpdir())) fs.rmSync(root, { recursive: true, force: true });
});

describe("repository identity and isolation", () => {
  it("shares one repoId across linked worktrees of the same common dir", () => {
    const main = identifyRepository(mainRepo, { allowTmpdir: true });
    const linked = identifyRepository(sharedWorktree, { allowTmpdir: true });
    expect(main.repoId).toMatch(/^repo_[a-f0-9]{16}$/);
    expect(linked.repoId).toBe(main.repoId);
    expect(linked.commonDir).toBe(main.commonDir);
    expect(main.primaryWorktree).toBe(real(mainRepo));
    expect(linked.primaryWorktree).toBe(real(mainRepo));
    expect(main.isolated).toBe(false);
    expect(main.protectedBranches).toEqual(["main", "master"]);
    expect(repoIdFromCommonDir(main.commonDir)).toBe(main.repoId);
  });

  it("treats an independent clone (different common dir) as a different repo", () => {
    const main = identifyRepository(mainRepo, { allowTmpdir: true });
    const clone = identifyRepository(spacedRepo, { allowTmpdir: true });
    expect(clone.repoId).not.toBe(main.repoId);
    expect(clone.commonDir).not.toBe(main.commonDir);
    expect(clone.name).toBe("second clone");
  });

  it("isolates tmpdir, configured prefixes and unregistered roots by default", () => {
    const settings = identifyRepository(mainRepo);
    expect(settings.isolated).toBe(true);
    expect(settings.isolatedReason).toBe("tmpdir");

    expect(resolveIsolation(real(mainRepo), { allowTmpdir: true })).toBeNull();
    expect(resolveIsolation(real(mainRepo), { allowTmpdir: true, isolatedPrefixes: [path.join(root, "main repo", "inside")] })).toBeNull();
    expect(resolveIsolation(real(mainRepo), { allowTmpdir: true, isolatedPrefixes: [root] })).toBe("container_prefix");
    expect(resolveIsolation(real(mainRepo), { allowTmpdir: true, registeredProjects: [path.join(root, "other")] })).toBe("unregistered_root");
    expect(resolveIsolation(real(mainRepo), { allowTmpdir: true, registeredProjects: [path.dirname(mainRepo)] })).toBeNull();
  });

  it("resolves repository identity against registered projects and settings", () => {
    const resolved = resolveRepository(mainRepo, {
      registeredProjects: () => [path.dirname(mainRepo)],
      settings: () => ({ isolatedPrefixes: [], protectedBranches: ["main"] })
    });
    expect(resolved.registered).toBe(true);
    expect(resolved.identity.protectedBranches).toEqual(["main"]);
    expect(resolved.identity.isolated).toBe(true); // 仍在 os.tmpdir() 下
    const missing = resolveRepository(spacedRepo, {
      registeredProjects: () => [path.join(root, "elsewhere")],
      settings: () => ({ isolatedPrefixes: [], protectedBranches: ["main", "master"] })
    });
    expect(missing.registered).toBe(false);
  });

  it("rejects non-repository directories with NOT_A_REPO", () => {
    const plain = path.join(root, "not a repo");
    fs.mkdirSync(plain, { recursive: true });
    expect(() => identifyRepository(plain, { allowTmpdir: true })).toThrowError(/Git 仓库/);
    try {
      identifyRepository(path.join(root, "missing"), {});
    } catch (error) {
      expect((error as GitCollabError).code).toBe("NOT_A_REPO");
    }
  });
});

describe("git capabilities", () => {
  it("reports availability, version and feature flags", () => {
    const caps = detectGitCapabilities({ cwd: mainRepo });
    expect(caps.available).toBe(true);
    expect(caps.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(caps.versionTuple?.[0]).toBeGreaterThanOrEqual(2);
    expect(caps.supportsPathFormatAbsolute).toBe(true);
    expect(caps.supportsWorktreeListPorcelainZ).toBe(true);
    const missing = detectGitCapabilities({ cwd: mainRepo, env: { PATH: "/nonexistent" } });
    expect(missing.available).toBe(false);
    expect(missing.reason).toBeTruthy();
  });
});

describe("worktree enumeration and read-only status", () => {
  it("lists main, linked (with spaces), external and bare flags without mutating state", () => {
    const before = git(mainRepo, "worktree", "list", "--porcelain");
    const detailed = listWorktreesDetailed(mainRepo);
    expect(detailed.entries.map(entry => entry.worktreePath)).toEqual([real(mainRepo), real(sharedWorktree)]);
    expect(detailed.entries[1]!.branch).toBe("myagent/task-1");
    expect(detailed.entries[0]!.branch).toBe("main");
    expect(detailed.entries.every(entry => entry.bare === false && entry.detached === false)).toBe(true);
    expect(legacyListWorktrees(mainRepo).map(item => item.branch).sort()).toEqual(["main", "myagent/task-1"]);
    // 只读：不存在任何修改
    expect(git(mainRepo, "worktree", "list", "--porcelain")).toBe(before);
    expect(git(mainRepo, "status", "--porcelain")).toBe("");
  });

  it("parses locked / prunable / detached / bare records", () => {
    const out = [
      "worktree /tmp/a b/repo", "HEAD 0123456789012345678901234567890123456789", "branch refs/heads/main", "",
      "worktree /tmp/wt", "HEAD 0123456789012345678901234567890123456789", "detached", "locked reason here", "prunable gitdir file points to non-existent location", "", ""
    ].join("\0");
    const entries = parseWorktreeListPorcelain(out, true);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.branch).toBe("main");
    expect(entries[1]!.detached).toBe(true);
    expect(entries[1]!.locked).toBe(true);
    expect(entries[1]!.lockedReason).toBe("reason here");
    expect(entries[1]!.prunable).toBe(true);
    const bare = parseWorktreeListPorcelain("worktree /tmp/bare.git\0bare\0", true);
    expect(bare[0]!.bare).toBe(true);
  });

  it("counts untracked separately from unstaged and keeps unpushed null without upstream", () => {
    writeFile(mainRepo, "tracked.txt", "new\n");
    git(mainRepo, "add", "tracked.txt");
    git(mainRepo, "commit", "-qm", "add tracked");
    writeFile(mainRepo, "tracked.txt", "changed\n");
    writeFile(mainRepo, "untracked file.txt", "hello\n");
    const snapshot = readWorktreeStatusSnapshot(mainRepo);
    expect(snapshot.counts.staged).toBe(0);
    expect(snapshot.counts.unstaged).toBe(1);
    expect(snapshot.counts.untracked).toBe(1);
    expect(snapshot.counts.conflict).toBe(0);
    expect(snapshot.upstream).toBeNull();
    expect(snapshot.counts.unpushed).toBeNull();
    expect(snapshot.counts.behind).toBeNull();
    expect(snapshot.hasConflict).toBe(false);
    expect(snapshot.mergeInProgress).toBe(false);
  });

  it("locates a bound checkout beyond the display limit without probing neighbouring worktrees", () => {
    const { repoId, commonDir } = identifyRepository(mainRepo, { allowTmpdir: true });
    const onlyWorktree = real(sharedWorktree);
    const result = discoverWorktrees(mainRepo, { repoId, commonDir, onlyWorktree, limit: 1,
      permits: dir => dir === onlyWorktree });
    expect(result.truncated).toBe(false);
    expect(result.worktrees.map(w => w.worktreePath)).toEqual([onlyWorktree]);
    expect(discoverWorktrees(mainRepo, { repoId, commonDir, limit: 1 }).truncated).toBe(true);
  });

  it("aggregates worktree views with sources and keeps other worktrees intact when one path disappears", () => {
    const identity = identifyRepository(mainRepo, { allowTmpdir: true });
    const map = buildTaskBranchMap([
      { id: "task-1", title: "T1", worktreePath: sharedWorktree, branchName: "myagent/task-1", baseRef: git(mainRepo, "rev-parse", "HEAD"), status: "completed" }
    ]);
    writeFile(sharedWorktree, "work.txt", "x\n");
    const first = discoverWorktrees(mainRepo, { repoId: identity.repoId, commonDir: identity.commonDir, taskByWorktree: map.byWorktree, busyWorktrees: new Set([real(sharedWorktree)]) });
    expect(first.worktrees).toHaveLength(2);
    const main = first.worktrees.find(view => view.worktreePath === real(mainRepo))!;
    const task = first.worktrees.find(view => view.worktreePath === real(sharedWorktree))!;
    expect(task.source).toBe("orica_task");
    expect(task.taskId).toBe("task-1");
    expect(task.taskTitle).toBe("T1");
    expect(task.counts.untracked).toBe(1);
    expect(task.busy).toBe(true);
    expect(task.isolated).toBe(false);
    expect(main.source).toBe("primary");
    expect(main.counts.untracked).toBe(0);

    // 外部把任务工作树移走：该工作树 access=missing，其它工作树不受影响
    fs.rmSync(sharedWorktree, { recursive: true, force: true });
    const second = discoverWorktrees(mainRepo, { repoId: identity.repoId, commonDir: identity.commonDir, taskByWorktree: map.byWorktree });
    const missing = second.worktrees.find(view => view.source === "orica_task");
    expect(missing?.access).toMatch(/missing|not_a_worktree/);
    expect(second.worktrees.find(view => view.worktreePath === real(mainRepo))?.access).toBe("ok");
  });
});

describe("task branch mapping", () => {
  it("maps task rows to branches and worktrees without renaming existing branches", () => {
    const map = buildTaskBranchMap([
      { id: "task-1", title: "T1", worktreePath: sharedWorktree, branchName: "myagent/task-1", baseRef: "abc", status: "completed", worktreeState: "active" },
      { id: "task-2", title: "T2", worktreePath: path.join(root, "absent"), branchName: "manual/fix", status: "running", worktreeState: "active" },
      { id: "task-3", title: "ignored", worktreePath: null, branchName: "myagent/task-3", status: "queued" }
    ]);
    expect(map.entries).toHaveLength(2);
    expect(taskIdForBranch(map, "myagent/task-1")).toBe("task-1");
    expect(taskForWorktree(map, sharedWorktree)?.taskId).toBe("task-1");
    expect(taskIdForBranch(map, "nope")).toBeUndefined();
    expect(map.byTaskId.get("task-2")?.blocksManualWrite).toBe(true);
    expect(map.byTaskId.get("task-1")?.blocksManualWrite).toBe(false);
    expect(() => assertTaskNotBlocking(map, path.join(root, "absent"))).toThrowError(/仍在执行中/);
    expect(() => assertTaskNotBlocking(map, sharedWorktree)).not.toThrow();
  });

  it("renders task branch templates and temp integration names", () => {
    expect(renderTaskBranch("myagent/{taskId}", "task 1")).toBe("myagent/task-1");
    expect(renderTaskBranch("team/{taskId}/work", "abc")).toBe("team/abc/work");
    expect(() => renderTaskBranch("///", "x")).toThrowError(/非法/);
    const opId = "op_0123456789abcdef0123456789abcdef";
    expect(tempIntegrationBranch(opId)).toBe("orica/integ/0123456789ab");
    expect(tempIntegrationWorktreePath("/repo/.git", opId)).toBe(path.join("/repo/.git", "myagent-integ", "0123456789ab"));
    expect(() => tempIntegrationBranch("op_short")).toThrowError(/12/);
    expect(() => assertNotInternalBranch("orica/integ/0123456789ab")).toThrowError(/内部/);
    expect(isValidBranchName(mainRepo, "feature/ok")).toBe(true);
    expect(isValidBranchName(mainRepo, "bad..name")).toBe(false);
  });
});

describe("path guard", () => {
  it("accepts repo-relative paths including spaces and rejects traversal", () => {
    expect(normalizeCollabPath("dir with space/file name.txt")).toBe("dir with space/file name.txt");
    expect(normalizeCollabPaths(["a/b.txt", "a/b.txt", "c d.txt"])).toEqual(["a/b.txt", "c d.txt"]);
    for (const bad of ["/etc/passwd", "../outside", "a/../../outside", "a\\b", "nul\0", "C:/windows", ""]) {
      try {
        normalizeCollabPath(bad);
        throw new Error(`expected rejection: ${bad}`);
      } catch (error) {
        expect((error as GitCollabError).code).toBe("INVALID_PARAMS");
      }
    }
  });

  it("rejects symlink escapes outside the worktree", () => {
    writeFile(mainRepo, "inside dir/file name.txt", "ok\n");
    fs.symlinkSync(os.tmpdir(), path.join(mainRepo, "escape-link"));
    const resolved = resolvePathInsideWorktree(mainRepo, "inside dir/file name.txt");
    expect(resolved.startsWith(real(mainRepo) + path.sep)).toBe(true);
    try {
      resolvePathInsideWorktree(mainRepo, "escape-link/evil.txt");
      throw new Error("expected symlink escape rejection");
    } catch (error) {
      expect((error as GitCollabError).code).toBe("NOT_A_WORKTREE");
    }
    expect(() => assertPathsInsideWorktree(mainRepo, ["escape-link/evil.txt"])).toThrowError(/路径越出工作树/);
    const known = listWorktreesDetailed(mainRepo).entries.map(entry => entry.worktreePath);
    expect(assertIsRegisteredWorktree(sharedWorktree, known)).toBe(real(sharedWorktree));
    try {
      assertIsRegisteredWorktree(spacedRepo, known);
      throw new Error("expected unregistered worktree rejection");
    } catch (error) {
      expect((error as GitCollabError).code).toBe("NOT_A_WORKTREE");
    }
  });
});

describe("repository and worktree mutex", () => {
  it("rejects a concurrent repo-level operation immediately with TARGET_BUSY", async () => {
    const key = repoLockKey("repo_test");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = withRepoLock("repo_test", async () => {
      expect(isLockHeld(key)).toBe(true);
      await gate;
      return "first";
    });
    await expect(withRepoLock("repo_test", () => "second")).rejects.toMatchObject({ code: "TARGET_BUSY" });
    release();
    await expect(first).resolves.toBe("first");
    expect(isLockHeld(key)).toBe(false);
    expect(heldLockCount()).toBe(0);
    await expect(withRepoLock("repo_test", () => "third")).resolves.toBe("third");
  });

  it("allows different worktrees in parallel but serializes repo + worktree locks", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const a = worktreeLockKey(real(mainRepo));
    const b = worktreeLockKey(real(sharedWorktree));
    const heldA = withWorktreeLock(real(mainRepo), async () => {
      await gate;
      return "a";
    });
    // 不同工作树互不阻塞
    await expect(withWorktreeLock(real(sharedWorktree), () => "b")).resolves.toBe("b");
    expect(isLockHeld(b)).toBe(false);
    // 同一工作树被占用 → TARGET_BUSY
    await expect(withRepoAndWorktreeLock("repo_test", real(mainRepo), () => "c")).rejects.toMatchObject({ code: "TARGET_BUSY" });
    expect(isLockHeld(repoLockKey("repo_test"))).toBe(false); // 失败时释放已取得的锁
    release();
    await expect(heldA).resolves.toBe("a");
    expect(isLockHeld(a)).toBe(false);
  });

  it("retries a native git lock at most once and maps to GIT_LOCKED", async () => {
    let attempts = 0;
    const started = Date.now();
    await expect(retryGitLock(async () => {
      attempts++;
      throw new GitCollabError("GIT_LOCKED", "Unable to create '.git/index.lock': File exists");
    })).rejects.toMatchObject({ code: "GIT_LOCKED" });
    expect(attempts).toBe(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(GIT_LOCK_RETRY_DELAY_MS - 5);
    let flip = 0;
    await expect(retryGitLock(() => {
      flip++;
      if (flip === 1) throw new Error("fatal: Unable to create '/repo/.git/index.lock': File exists");
      return "recovered";
    })).resolves.toBe("recovered");
    expect(flip).toBe(2);
  });
});

describe("error classification and forbidden git arguments", () => {
  it("maps stderr text to the RFC error codes", () => {
    const stderrError = (text: string) => Object.assign(new Error("Command failed"), { stderr: text });
    const push = ["push", "-u", "origin", "main"];
    expect(classifyGitError(stderrError("fatal: Unable to create '.git/index.lock': File exists"), { args: ["add", "."] }).code).toBe("GIT_LOCKED");
    expect(classifyGitError(stderrError("fatal: not a git repository (or any of the parent directories): .git")).code).toBe("NOT_A_REPO");
    expect(classifyGitError(stderrError("fatal: unable to auto-detect email address (got 'root@host.(none)')"), { args: ["commit", "-m", "x"] }).code).toBe("IDENTITY_MISSING");
    expect(classifyGitError(stderrError("! [rejected] main -> main (non-fast-forward)\nerror: failed to push"), { args: push }).code).toBe("PUSH_NOT_FAST_FORWARD");
    expect(classifyGitError(stderrError("remote: Permission to org/repo.git denied to user\nfatal: Authentication failed"), { args: push }).code).toBe("PUSH_NO_PERMISSION");
    for (const error of ["Permission denied (publickey).", "fatal: could not read Username: terminal prompts disabled"]) {
      expect(classifyGitError(stderrError(error), { args: ["ls-remote", "--refs", "origin"] }).code).toBe("PUSH_NO_PERMISSION");
    }
    expect(classifyGitError(stderrError("remote: error: GH006: Protected branch update failed\n! [remote rejected] main -> main (protected branch hook declined)"), { args: push }).code).toBe("PUSH_REJECTED_OTHER");
    expect(classifyGitError(stderrError("fatal: unable to access 'https://x-access-token:secret@github.com/org/repo.git/': Failed to connect"), { args: push }).code).toBe("INTERNAL");
    expect(classifyGitError(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), { args: push }).code).toBe("PUSH_UNCERTAIN");
    expect(classifyGitError(stderrError("error: pre-commit hook failed"), { args: ["commit", "-m", "x"] }).code).toBe("HOOK_FAILED");
    expect(classifyGitError(stderrError("CONFLICT (content): Merge conflict in a.txt\nAutomatic merge failed"), { args: ["merge", "x"] }).code).toBe("CONFLICT_PRESENT");
    expect(classifyGitError(stderrError("fatal: 'origin' does not appear to be a git repository"), { args: push }).code).toBe("REMOTE_NOT_FOUND");
  });

  it("sanitizes credentials out of messages", () => {
    expect(sanitizeGitDetail("fatal: https://user:token@github.com/org/repo.git\nnext line")).toBe("fatal: https://***@github.com/org/repo.git");
    const error = new GitCollabError("PUSH_NO_PERMISSION", "remote: https://x-access-token:abc@github.com/a/b.git denied", { remoteOutput: "ghp_secrettoken123" });
    const payload = error.toOperationError();
    expect(payload.code).toBe("PUSH_NO_PERMISSION");
    expect(JSON.stringify(payload)).not.toContain("abc@");
    expect(JSON.stringify(payload)).not.toContain("ghp_secrettoken123");
    expect(error.retryable).toBe(false);
  });

  it("hard-forbids force push, reset --hard, clean and forced worktree removal before execution", () => {
    const forbidden: Array<[string[], string]> = [
      [["push", "--force", "origin", "main"], "REMOTE_FORCE_FORBIDDEN"],
      [["push", "-f", "origin", "main"], "REMOTE_FORCE_FORBIDDEN"],
      [["push", "--force-with-lease", "origin", "main"], "REMOTE_FORCE_FORBIDDEN"],
      [["push", "origin", "+refs/heads/main:refs/heads/main"], "REMOTE_FORCE_FORBIDDEN"],
      [["push", "--all", "origin"], "REMOTE_FORCE_FORBIDDEN"],
      [["reset", "--hard", "HEAD"], "INVALID_PARAMS"],
      [["clean", "-fd"], "INVALID_PARAMS"],
      [["checkout", "--", "."], "INVALID_PARAMS"],
      [["branch", "-D", "main"], "INVALID_PARAMS"],
      [["worktree", "remove", "--force", "/tmp/x"], "INVALID_PARAMS"]
    ];
    for (const [args, code] of forbidden) {
      try {
        assertSafeGitArgs(args);
        throw new Error(`expected rejection: ${args.join(" ")}`);
      } catch (error) {
        expect((error as GitCollabError).code, args.join(" ")).toBe(code);
      }
    }
    // 允许项：普通推送、临时集成分支清理（唯一允许名单）、只读命令
    expect(() => assertSafeGitArgs(["push", "-u", "origin", "feature/x"])).not.toThrow();
    expect(() => assertSafeGitArgs(["branch", "-D", "orica/integ/0123456789ab"])).not.toThrow();
    expect(() => assertSafeGitArgs(["status", "--porcelain=v1", "-z"])).not.toThrow();
    expect(() => assertSafeGitArgs(["--version"])).not.toThrow();
    // 走适配器时同样被拦（不产生任何 git 调用副作用）
    const blocked = runGitResult(mainRepo, ["push", "--force", "origin", "main"]);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe("REMOTE_FORCE_FORBIDDEN");
    expect(() => runGit(mainRepo, ["reset", "--hard", "HEAD"])).toThrowError(/reset --hard/);
    expect(git(mainRepo, "rev-parse", "HEAD")).toBe(git(mainRepo, "rev-parse", "HEAD"));
  });

  it("exposes every adapter failure as a classified GitCollabError", () => {
    expect(runGitResult(mainRepo, ["rev-parse", "--verify", "refs/heads/does-not-exist"]).ok).toBe(false);
    expect(runGit(mainRepo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("main");
    expect(GIT_COLLAB_ERROR_CODES.length).toBe(40);
  });
});

describe("operation journal foundations", () => {
  it("derives stable planId / targetKey / second-confirm tokens", () => {
    const request = { a: 1, b: { c: [2, 3], d: "x" } };
    const reordered = { b: { d: "x", c: [2, 3] }, a: 1 };
    const id = computePlanId("commit", "fp1", request);
    expect(id).toBe(computePlanId("commit", "fp1", reordered));
    expect(id).not.toBe(computePlanId("merge", "fp1", request));
    expect(id).not.toBe(computePlanId("commit", "fp2", request));
    expect(computeTargetKey("/repo/wt", "myagent/task-1")).toHaveLength(16);
    expect(computeTargetKey("/repo/wt", "myagent/task-1")).toBe(computeTargetKey("/repo/wt", "myagent/task-1"));
    expect(computeTargetKey("/repo/wt", "myagent/task-2")).not.toBe(computeTargetKey("/repo/wt", "myagent/task-1"));
    const token = computeSecondConfirmToken("fp1");
    expect(verifySecondConfirmToken("fp1", token)).toBe(true);
    expect(verifySecondConfirmToken("fp2", token)).toBe(false);
    expect(verifySecondConfirmToken("fp1", undefined)).toBe(false);
  });

  it("replays an existing receipt for the same planId instead of executing twice", () => {
    const journal = new InMemoryOperationJournal();
    const planId = computePlanId("commit", "fp1", { message: "m" });
    const started = beginExecution(journal, { planId, repoId: "repo_a", action: "commit", planFingerprint: "fp1", requestJson: "{}", now: 1000, expiresAt: 2000 });
    expect(started.replayed).toBe(false);
    if (started.replayed) throw new Error("unexpected replay");
    recordTargetResult(journal, started.operationId, {
      targetKey: "t1", worktreePath: "/repo/wt", branch: "myagent/task-1", status: "done", beforeSha: "a", afterSha: "b", resultJson: JSON.stringify({ files: 2, retryable: false })
    });
    const finalState = finalizeOperation(journal, started.operationId, { now: 1500 });
    expect(finalState.state).toBe("done");
    expect(finalState.finishedAt).toBe(1500);

    const replay = beginExecution(journal, { planId, repoId: "repo_a", action: "commit", planFingerprint: "fp1", requestJson: "{}", now: 1600, expiresAt: 2000 });
    expect(replay.replayed).toBe(true);
    if (!replay.replayed) throw new Error("expected replay");
    expect(replay.receipt.replayed).toBe(true);
    expect(replay.receipt.operationId).toBe(started.operationId);
    expect(replay.receipt.targets).toEqual([
      expect.objectContaining({ targetKey: "t1", status: "done", beforeSha: "a", afterSha: "b", files: 2, retryable: false })
    ]);
    expect(journal.operations.size).toBe(1);

    // 指纹变化 → PLAN_STALE，不执行也不覆盖
    expect(() => beginExecution(journal, { planId, repoId: "repo_a", action: "commit", planFingerprint: "fp2", requestJson: "{}", now: 1700 })).toThrowError(/指纹/);
    expect(journal.operations.size).toBe(1);
  });

  it("enforces plan expiry, operation state machine and reconciliation rules", () => {
    const journal = new InMemoryOperationJournal();
    expect(() => beginExecution(journal, {
      planId: "p-expired", repoId: "repo_a", action: "push", planFingerprint: "fp", requestJson: "{}", now: 5000, expiresAt: 4000
    })).toThrowError(/过期/);
    expect(journal.operations.size).toBe(0);

    const planId = computePlanId("push", "fp", { remote: "origin" });
    const begun = beginExecution(journal, { planId, repoId: "repo_a", action: "push", planFingerprint: "fp", requestJson: "{\"remote\":\"origin\"}", now: 1000, expiresAt: 9000 });
    if (begun.replayed) throw new Error("unexpected replay");
    recordTargetResult(journal, begun.operationId, { targetKey: "t1", status: "uncertain", resultJson: JSON.stringify({ retryable: true }) });
    const uncertain = finalizeOperation(journal, begun.operationId, { now: 2000 });
    expect(uncertain.state).toBe("uncertain");
    expect(canReconcileOpState(uncertain.state)).toBe(true);
    expect(canTransitionOpState(uncertain.state, "done")).toBe(true);
    expect(canTransitionOpState("done", "failed")).toBe(false);
    expect(() => abortOperation(journal, begun.operationId, 2100)).toThrowError(/不可取消/);

    // 仅 uncertain 可核对；指纹不一致 → PLAN_STALE
    expect(() => assertReconcilable(journal, begun.operationId, "other-fp")).toThrowError(/指纹/);
    const record = assertReconcilable(journal, begun.operationId);
    expect(record.id).toBe(begun.operationId);
    journal.updateState(begun.operationId, "done", { now: 2200 });
    expect(() => assertReconcilable(journal, begun.operationId)).toThrowError(/uncertain/);

    // 取消/作废：只改账本
    const toAbort = beginExecution(journal, { planId: "p-abort", repoId: "repo_a", action: "merge", planFingerprint: "fp2", requestJson: "{}", now: 3000 }).replayed;
    expect(toAbort).toBe(false);
    const abortRecord = [...journal.operations.values()].find(item => item.planId === "p-abort")!;
    expect(abortOperation(journal, abortRecord.id, 3100).state).toBe("aborted");
    expect(abortOperation(journal, abortRecord.id, 3200).state).toBe("aborted");

    // 任一目标 failed → 整体 failed
    const batch = beginExecution(journal, { planId: "p-batch", repoId: "repo_a", action: "commit", planFingerprint: "fp3", requestJson: "{}", now: 4000 });
    if (batch.replayed) throw new Error("unexpected replay");
    recordTargetResult(journal, batch.operationId, { targetKey: "t1", status: "done" });
    recordTargetResult(journal, batch.operationId, { targetKey: "t2", status: "failed", errorCode: "HOOK_FAILED", errorMessage: "pre-commit failed", resultJson: JSON.stringify({ retryable: true }) });
    const failed = finalizeOperation(journal, batch.operationId, { now: 4100 });
    expect(failed.state).toBe("failed");
    const receipt = buildReceipt(journal, failed);
    expect(receipt.replayed).toBeUndefined();
    expect(receipt.targets.find(target => target.targetKey === "t2")?.error?.code).toBe("HOOK_FAILED");
    expect(receipt.targets.find(target => target.targetKey === "t2")?.retryable).toBe(true);
  });
});

describe("gitCommit noVerify compatibility (RFC §5.1)", () => {
  it("keeps --no-verify by default and runs hooks only when noVerify is false", () => {
    const hookDir = path.join(mainRepo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(path.join(hookDir, "pre-commit"), "#!/bin/sh\necho 'hook blocked' >&2\nexit 1\n", { mode: 0o755 });

    writeFile(mainRepo, "a.txt", "one\n");
    git(mainRepo, "add", "a.txt");
    // 旧调用方式（默认）不跑钩子
    expect(gitCommit(mainRepo, "legacy call", { all: false }).committed).toBe(true);

    writeFile(mainRepo, "b.txt", "two\n");
    git(mainRepo, "add", "b.txt");
    expect(() => gitCommit(mainRepo, "manual call", { all: false, noVerify: false })).toThrow();
    // 钩子失败保留暂存区，不丢改动
    expect(git(mainRepo, "diff", "--cached", "--name-only")).toContain("b.txt");
    expect(git(mainRepo, "log", "-1", "--pretty=%s")).toBe("legacy call");
  });
});

describe("worktree view contract", () => {
  it("matches the RFC GitWorktreeView field contract", () => {
    const view: GitWorktreeView = discoverWorktrees(mainRepo, {
      repoId: identifyRepository(mainRepo, { allowTmpdir: true }).repoId,
      commonDir: identifyRepository(mainRepo, { allowTmpdir: true }).commonDir
    }).worktrees[0]!;
    expect(Object.keys(view)).toEqual(expect.arrayContaining([
      "worktreePath", "branch", "headSha", "detached", "bare", "locked", "prunable",
      "source", "access", "isolated", "upstream", "counts", "mergeInProgress", "busy", "checkedAt", "stale"
    ]));
    expect(view.checkedAt).toBeGreaterThan(0);
  });
});
