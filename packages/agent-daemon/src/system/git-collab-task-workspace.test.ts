import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrateGitCollab } from "../db/schema/git-collab.js";
import { migrateGitWorkspace } from "../db/schema/git-workspace.js";
import { createGitWorkspaceRepository } from "../db/git-workspace.js";
import * as gitExec from "../git/exec.js";
import * as gitRepository from "../git/repository.js";
import { createWorktree, worktreeRootOf, type WorktreeInfo } from "../sandbox/git-worktree.js";
import {
  bindTaskWorkspace,
  getTaskWorkspaceBinding,
  inspectTaskWorkspace,
  isTaskExecutionProtected,
  recognizeExternalWorktrees,
  reconcileTaskWorkspacesAfterRecovery,
  refreshTaskWorkspaceBinding,
  taskMemberOf
} from "./task-workspace-lifecycle.js";

const real = (target: string) => fs.realpathSync.native(target);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" }
  }).trim();
}

let root = "";
let db: Database.Database;
let repo = "";
let baseSha = "";

function initRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test User");
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "initial");
  return dir;
}

/** Minimal tasks surface used by the lifecycle module (same columns as db schema). */
function createTasksTable(database: Database.Database) {
  database.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      workspace_path TEXT NOT NULL,
      isolation TEXT NOT NULL DEFAULT 'local',
      worktree_path TEXT,
      branch_name TEXT,
      base_ref TEXT,
      worktree_state TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      worker_id TEXT,
      bot_id TEXT,
      group_id TEXT,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);
}

function insertTask(row: {
  id: string;
  workspacePath: string;
  isolation?: "local" | "worktree";
  worktreePath?: string | null;
  branchName?: string | null;
  baseRef?: string | null;
  worktreeState?: "active" | "applied" | "discarded" | null;
  status?: string;
  workerId?: string | null;
  botId?: string | null;
  groupId?: string | null;
}) {
  db.prepare(`INSERT INTO tasks (id, workspace_path, isolation, worktree_path, branch_name, base_ref,
      worktree_state, status, worker_id, bot_id, group_id, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.id, row.workspacePath, row.isolation ?? "worktree",
    row.worktreePath ?? null, row.branchName ?? null, row.baseRef ?? null,
    row.worktreeState ?? null, row.status ?? "queued",
    row.workerId ?? null, row.botId ?? null, row.groupId ?? null, Date.now()
  );
}

function newWorktree(id: string): WorktreeInfo {
  return createWorktree(repo, id);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-task-workspace-"));
  repo = initRepo(path.join(root, "project"));
  baseSha = git(repo, "rev-parse", "HEAD");
  db = new Database(":memory:");
  migrateGitCollab(db);
  migrateGitWorkspace(db);
  createTasksTable(db);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  if (root.startsWith(os.tmpdir())) fs.rmSync(root, { recursive: true, force: true });
});

describe("task workspace lifecycle bindings", () => {
  it("records task, member, repository, branch, worktree and baseline on materialization", () => {
    const info = newWorktree("task_a");
    insertTask({
      id: "task_a", workspacePath: repo, worktreePath: info.worktreePath,
      branchName: info.branch, baseRef: info.baseRef, worktreeState: "active", status: "running"
    });

    const binding = bindTaskWorkspace(db, "task_a", { worktree: info });
    const identity = gitRepository.identifyRepository(repo, { allowTmpdir: true });

    expect(binding.repoId).toBe(identity.repoId);
    expect(binding.repoId).toMatch(/^repo_[a-f0-9]{16}$/);
    expect(binding.commonDir).toBe(identity.commonDir);
    expect(binding.primaryWorktree).toBe(real(repo));
    expect(binding.memberKind).toBe("task");
    expect(binding.memberId).toBe("task_a");
    expect(binding.branch).toBe(info.branch);
    expect(binding.worktreePath).toBe(info.worktreePath);
    expect(binding.baseRef).toBe(baseSha);
    expect(binding.baseRef).toBe(info.baseRef);
    expect(binding.headSha).toBe(baseSha);
    expect(binding.state).toBe("active");
    expect(binding.source).toBe("orica_task");
    expect(binding.isolation).toBe("worktree");

    const repoRow = createGitWorkspaceRepository(db).listGitRepositories();
    expect(repoRow).toHaveLength(1);
    expect(repoRow[0]).toMatchObject({ repoId: identity.repoId, commonDir: identity.commonDir });
    const wtRows = createGitWorkspaceRepository(db).listGitWorktreeRegistrations(identity.repoId);
    expect(wtRows).toHaveLength(1);
    expect(wtRows[0]).toMatchObject({ taskId: "task_a", source: "orica_task", branch: info.branch });
    expect(getTaskWorkspaceBinding(db, "task_a")?.worktreePath).toBe(info.worktreePath);
  });

  it("marks a deferred worktree as pending, then active after materialization without duplicating bindings", () => {
    insertTask({ id: "task_b", workspacePath: repo, status: "queued" });
    const pending = bindTaskWorkspace(db, "task_b");
    expect(pending.state).toBe("pending");
    expect(pending.stateReason).toBe("worktree-not-materialized");
    expect(pending.worktreePath).toBeNull();
    expect(pending.repoId).toMatch(/^repo_/);

    const info = newWorktree("task_b");
    db.prepare(`UPDATE tasks SET worktree_path=?, branch_name=?, base_ref=?, worktree_state='active', status='running' WHERE id=?`)
      .run(info.worktreePath, info.branch, info.baseRef, "task_b");
    const active = bindTaskWorkspace(db, "task_b", { worktree: info });
    expect(active.state).toBe("active");
    expect(active.worktreePath).toBe(info.worktreePath);
    expect(active.branch).toBe(info.branch);
    expect(active.baseRef).toBe(baseSha);
    expect(active.createdAt).toBe(pending.createdAt);
    expect(createGitWorkspaceRepository(db).listTaskWorkspaceBindings()).toHaveLength(1);

    // Re-binding after duplicate dispatch keeps the same worktree/branch and timestamps.
    const again = bindTaskWorkspace(db, "task_b", { worktree: info, now: pending.createdAt + 5000 });
    expect(again.worktreePath).toBe(active.worktreePath);
    expect(again.branch).toBe(active.branch);
    expect(again.createdAt).toBe(active.createdAt);
    expect(createGitWorkspaceRepository(db).listTaskWorkspaceBindings()).toHaveLength(1);
  });

  it("attributes member identity to worker, bot, or group before falling back to the task", () => {
    expect(taskMemberOf({ id: "t", workerId: "worker_1", botId: "bot_1", groupId: "g_1" }))
      .toEqual({ kind: "worker", id: "worker_1" });
    expect(taskMemberOf({ id: "t", workerId: null, botId: "bot_1", groupId: "g_1" }))
      .toEqual({ kind: "bot", id: "bot_1" });
    expect(taskMemberOf({ id: "t", workerId: null, botId: null, groupId: "g_1" }))
      .toEqual({ kind: "group", id: "g_1" });
    expect(taskMemberOf({ id: "t", workerId: null, botId: null, groupId: null }))
      .toEqual({ kind: "task", id: "t" });

    const info = newWorktree("worker_1");
    insertTask({
      id: "task_w", workspacePath: repo, worktreePath: info.worktreePath, branchName: info.branch,
      baseRef: info.baseRef, worktreeState: "active", workerId: "worker_1", botId: "bot_1", groupId: "g_1"
    });
    const binding = bindTaskWorkspace(db, "task_w", { worktree: info });
    expect(binding.memberKind).toBe("worker");
    expect(binding.memberId).toBe("worker_1");
    expect(binding.workerId).toBe("worker_1");
    expect(binding.botId).toBe("bot_1");
    expect(binding.groupId).toBe("g_1");
  });

  it("backfills legacy worktree tasks on recovery without creating or deleting any worktree", () => {
    const info = newWorktree("legacy_1");
    insertTask({
      id: "legacy_1", workspacePath: repo, worktreePath: info.worktreePath,
      branchName: info.branch, baseRef: info.baseRef, worktreeState: "active", status: "completed"
    });
    insertTask({ id: "legacy_local", workspacePath: repo, isolation: "local", status: "completed" });
    const before = git(repo, "worktree", "list", "--porcelain");

    const first = reconcileTaskWorkspacesAfterRecovery(db);
    expect(first.created).toBe(1);
    expect(first.total).toBe(1);
    expect(getTaskWorkspaceBinding(db, "legacy_1")?.state).toBe("active");
    expect(getTaskWorkspaceBinding(db, "legacy_local")).toBeUndefined();
    expect(git(repo, "worktree", "list", "--porcelain")).toBe(before);

    const second = reconcileTaskWorkspacesAfterRecovery(db);
    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
    expect(createGitWorkspaceRepository(db).listTaskWorkspaceBindings()).toHaveLength(1);
  });

  it("resolves each real project once per recovery and checks each active worktree with one Git call", () => {
    const alias = path.join(root, "项目别名");
    fs.symlinkSync(repo, alias, "junction");
    const first = newWorktree("first").worktreePath;
    const second = path.join(root, "另一 工作树");
    git(repo, "worktree", "add", "-q", "-b", "second", second, "HEAD");
    git(second, "commit", "--allow-empty", "-qm", "new head");
    const secondHead = git(second, "rev-parse", "HEAD");
    insertTask({ id: "first", workspacePath: repo, worktreePath: first, status: "completed" });
    insertTask({ id: "second", workspacePath: alias, worktreePath: second, status: "completed" });
    insertTask({ id: "done", workspacePath: repo, worktreePath: first, status: "completed", worktreeState: "applied" });
    const identify = vi.spyOn(gitRepository, "identifyRepository");
    const run = vi.spyOn(gitExec, "runGit");
    const result = vi.spyOn(gitExec, "runGitResult");
    const progress = vi.fn(() => createGitWorkspaceRepository(db).listTaskWorkspaceBindings().length);

    const recovery = reconcileTaskWorkspacesAfterRecovery(db, { onProgress: progress });
    expect(recovery.created).toBe(3);
    expect(progress.mock.results.map(call => call.value)).toEqual([1, 2, 3]);
    expect(identify).toHaveBeenCalledTimes(1);
    const calls = [...run.mock.calls, ...result.mock.calls];
    for (const dir of [first, second]) {
      const probes = calls.filter(([cwd]) => real(cwd) === real(dir));
      expect(probes).toHaveLength(1);
      expect(probes[0][1]).toEqual(expect.arrayContaining(["rev-parse", "--git-common-dir", "HEAD"]));
    }
    expect(getTaskWorkspaceBinding(db, "first")).toMatchObject({ state: "active", headSha: baseSha });
    expect(getTaskWorkspaceBinding(db, "second")).toMatchObject({ state: "active", headSha: secondHead });
    expect(getTaskWorkspaceBinding(db, "done")?.state).toBe("applied");

    git(first, "commit", "--allow-empty", "-qm", "changed between recoveries");
    reconcileTaskWorkspacesAfterRecovery(db);
    expect(identify).toHaveBeenCalledTimes(2);
    expect(getTaskWorkspaceBinding(db, "first")?.headSha).toBe(git(first, "rev-parse", "HEAD"));
    bindTaskWorkspace(db, "first");
    expect(identify).toHaveBeenCalledTimes(3);
  });

  it("does not trust a stale worktree listing after a different repository replaces the directory", () => {
    const { worktreePath } = newWorktree("replaced");
    insertTask({ id: "replaced", workspacePath: repo, worktreePath, status: "completed" });
    reconcileTaskWorkspacesAfterRecovery(db);
    fs.rmSync(worktreePath, { recursive: true, force: true });
    initRepo(worktreePath);
    git(worktreePath, "commit", "--allow-empty", "-qm", "foreign");
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(real(worktreePath).split(path.sep).join("/"));
    reconcileTaskWorkspacesAfterRecovery(db);
    expect(getTaskWorkspaceBinding(db, "replaced")).toMatchObject({
      state: "invalid", stateReason: "repo-common-dir-mismatch", headSha: baseSha
    });
  });

  it("retains a valid binding with its baseline when the worktree has an unborn HEAD", () => {
    const { worktreePath } = newWorktree("unborn");
    git(worktreePath, "checkout", "-q", "--orphan", "new-branch");
    insertTask({ id: "unborn", workspacePath: repo, worktreePath, baseRef: baseSha, status: "completed" });
    reconcileTaskWorkspacesAfterRecovery(db);
    expect(getTaskWorkspaceBinding(db, "unborn")).toMatchObject({ state: "active", headSha: baseSha });
  });

  it("still checks existing ownership and retries repository identification after a transient failure", () => {
    const { worktreePath } = newWorktree("original");
    insertTask({ id: "original", workspacePath: repo, worktreePath, status: "completed" });
    bindTaskWorkspace(db, "original");
    fs.rmSync(worktreePath, { recursive: true, force: true });
    initRepo(worktreePath);
    insertTask({ id: "later", workspacePath: repo, status: "completed" });
    db.prepare("UPDATE tasks SET updated_at = 0 WHERE id = 'later'").run();
    const identify = vi.spyOn(gitRepository, "identifyRepository").mockImplementationOnce(() => {
      throw new Error("temporary failure");
    });

    reconcileTaskWorkspacesAfterRecovery(db);
    expect(identify).toHaveBeenCalledTimes(2);
    expect(getTaskWorkspaceBinding(db, "original")).toMatchObject({
      state: "invalid", stateReason: "repo-common-dir-mismatch"
    });
    expect(getTaskWorkspaceBinding(db, "later")?.repoId).toBe(getTaskWorkspaceBinding(db, "original")?.repoId);
  });

  it("falls back to separate ownership and HEAD checks on malformed combined output", () => {
    const { worktreePath } = newWorktree("fallback");
    insertTask({ id: "fallback", workspacePath: repo, worktreePath, status: "completed" });
    const original = gitExec.runGit;
    const run = vi.spyOn(gitExec, "runGit").mockImplementation((cwd, args, options) =>
      cwd === worktreePath && args.includes("--git-common-dir") && args.includes("HEAD")
        ? "true\nfalse\n.git\ntruncated\n"
        : original(cwd, args, options)
    );
    reconcileTaskWorkspacesAfterRecovery(db);
    expect(run).toHaveBeenCalledWith(worktreePath, ["rev-parse", "HEAD"]);
    expect(getTaskWorkspaceBinding(db, "fallback")).toMatchObject({ state: "active", headSha: baseSha });
  });

  it("flags a removed worktree directory as missing and keeps the branch and task record intact", () => {
    const info = newWorktree("task_missing");
    insertTask({
      id: "task_missing", workspacePath: repo, worktreePath: info.worktreePath,
      branchName: info.branch, baseRef: info.baseRef, worktreeState: "active", status: "failed"
    });
    bindTaskWorkspace(db, "task_missing", { worktree: info });
    fs.rmSync(info.worktreePath, { recursive: true, force: true });

    const refreshed = refreshTaskWorkspaceBinding(db, "task_missing");
    expect(refreshed?.state).toBe("missing");
    expect(refreshed?.stateReason).toBe("worktree-directory-missing");
    expect(refreshed?.branch).toBe(info.branch);
    expect(git(repo, "rev-parse", "--verify", `refs/heads/${info.branch}`)).toMatch(/^[a-f0-9]{40}$/);
    // Recovery must not recreate or delete anything.
    reconcileTaskWorkspacesAfterRecovery(db);
    expect(fs.existsSync(info.worktreePath)).toBe(false);
    expect(getTaskWorkspaceBinding(db, "task_missing")?.state).toBe("missing");
  });

  it("flags a replaced directory as invalid when it is no longer a worktree of the same repository", () => {
    const info = newWorktree("task_drift");
    insertTask({
      id: "task_drift", workspacePath: repo, worktreePath: info.worktreePath,
      branchName: info.branch, baseRef: info.baseRef, worktreeState: "active", status: "completed"
    });
    bindTaskWorkspace(db, "task_drift", { worktree: info });
    fs.rmSync(info.worktreePath, { recursive: true, force: true });
    fs.mkdirSync(info.worktreePath, { recursive: true });

    const refreshed = refreshTaskWorkspaceBinding(db, "task_drift");
    expect(refreshed?.state).toBe("invalid");
    expect(refreshed?.stateReason).toBe("not-a-worktree");
    expect(inspectTaskWorkspace({ isolation: "worktree", worktreePath: info.worktreePath, worktreeState: "active" }, null))
      .toEqual({ state: "active", reason: null });
  });

  it("protects worktrees of running tasks from missing/invalid downgrade during refresh and recovery", () => {
    const info = newWorktree("task_running");
    insertTask({
      id: "task_running", workspacePath: repo, worktreePath: info.worktreePath,
      branchName: info.branch, baseRef: info.baseRef, worktreeState: "active", status: "running"
    });
    bindTaskWorkspace(db, "task_running", { worktree: info });
    expect(isTaskExecutionProtected({ status: "running" })).toBe(true);
    expect(isTaskExecutionProtected({ status: "queued" })).toBe(true);
    expect(isTaskExecutionProtected({ status: "completed" })).toBe(false);

    // Directory temporarily unavailable while the task still runs: keep the active binding.
    fs.rmSync(info.worktreePath, { recursive: true, force: true });
    const row = db.prepare(`SELECT id, workspace_path as workspacePath, isolation, worktree_path as worktreePath,
        branch_name as branchName, base_ref as baseRef, worktree_state as worktreeState, status,
        worker_id as workerId, bot_id as botId, group_id as groupId FROM tasks WHERE id='task_running'`).get() as never;
    const kept = bindTaskWorkspace(db, "task_running", { task: row });
    expect(kept.state).toBe("active");
    expect(kept.stateReason).toContain("protected:");

    const onProgress = vi.fn();
    const recovery = reconcileTaskWorkspacesAfterRecovery(db, { onProgress });
    expect(recovery.protectedSkipped).toBe(1);
    expect(onProgress).not.toHaveBeenCalled();
    expect(getTaskWorkspaceBinding(db, "task_running")?.state).toBe("active");
  });

  it("syncs applied and discarded terminal states while retaining the binding row", () => {
    const appliedInfo = newWorktree("task_applied");
    insertTask({
      id: "task_applied", workspacePath: repo, worktreePath: appliedInfo.worktreePath,
      branchName: appliedInfo.branch, baseRef: appliedInfo.baseRef, worktreeState: "active", status: "completed"
    });
    bindTaskWorkspace(db, "task_applied", { worktree: appliedInfo });
    expect(refreshTaskWorkspaceBinding(db, "task_applied", { worktreeState: "applied" })?.state).toBe("applied");

    const discardedInfo = newWorktree("task_discarded");
    insertTask({
      id: "task_discarded", workspacePath: repo, worktreePath: discardedInfo.worktreePath,
      branchName: discardedInfo.branch, baseRef: discardedInfo.baseRef, worktreeState: "active", status: "completed"
    });
    bindTaskWorkspace(db, "task_discarded", { worktree: discardedInfo });
    expect(refreshTaskWorkspaceBinding(db, "task_discarded", { worktreeState: "discarded" })?.state).toBe("discarded");
    expect(createGitWorkspaceRepository(db).listTaskWorkspaceBindings()).toHaveLength(2);
  });

  it("recognizes external and orphan worktrees without touching them", () => {
    const taskInfo = newWorktree("task_owned");
    insertTask({
      id: "task_owned", workspacePath: repo, worktreePath: taskInfo.worktreePath,
      branchName: taskInfo.branch, baseRef: taskInfo.baseRef, worktreeState: "active", status: "running"
    });
    bindTaskWorkspace(db, "task_owned", { worktree: taskInfo });

    const externalPath = path.join(root, "external-editor", "codex-wt");
    git(repo, "worktree", "add", "-q", "-b", "codex/external", externalPath, "HEAD");
    const orphanPath = path.join(worktreeRootOf(repo), "orphan_leftover");
    git(repo, "worktree", "add", "-q", "-b", "myagent/orphan", orphanPath, "HEAD");
    const externalBefore = git(repo, "worktree", "list", "--porcelain");

    const result = recognizeExternalWorktrees(db, repo, { worktreeRoot: worktreeRootOf(repo) });
    expect(result?.repoId).toMatch(/^repo_/);
    const byPath = new Map(result!.external.map(item => [item.worktreePath, item]));
    expect(byPath.get(real(externalPath))).toMatchObject({ source: "external", branch: "codex/external" });
    expect(byPath.get(real(orphanPath))).toMatchObject({ source: "orica_orphan", branch: "myagent/orphan" });
    expect(byPath.has(real(taskInfo.worktreePath))).toBe(false);
    expect(byPath.has(real(repo))).toBe(false);
    expect(git(repo, "worktree", "list", "--porcelain")).toBe(externalBefore);

    const registry = createGitWorkspaceRepository(db).listGitWorktreeRegistrations();
    expect(registry.find(row => row.worktreePath === real(taskInfo.worktreePath))?.source).toBe("orica_task");
    expect(registry.find(row => row.worktreePath === real(externalPath))?.source).toBe("external");

    // Recognition is idempotent.
    const countBefore = registry.length;
    recognizeExternalWorktrees(db, repo, { worktreeRoot: worktreeRootOf(repo) });
    expect(createGitWorkspaceRepository(db).listGitWorktreeRegistrations()).toHaveLength(countBefore);
  });

  it("returns null for non-repository workspaces without throwing", () => {
    const plain = path.join(root, "plain");
    fs.mkdirSync(plain, { recursive: true });
    insertTask({ id: "task_plain", workspacePath: plain, isolation: "local", status: "queued" });
    const binding = bindTaskWorkspace(db, "task_plain");
    expect(binding.repoId).toBeNull();
    expect(binding.isolation).toBe("local");
    expect(binding.state).toBe("active");
    expect(recognizeExternalWorktrees(db, plain)).toBeNull();
  });
});
