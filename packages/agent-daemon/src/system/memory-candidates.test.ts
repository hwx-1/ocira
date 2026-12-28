import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryCandidateStore } from "../memory/candidates.js";
import type { DaemonDatabase } from "../db/sqlite.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-memory-candidates-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "daemon.db");
const project = path.join(home, "project");
const otherProject = path.join(home, "other-project");
const owner = "owner-a";
const check = (command: string, changes = {}) => ({
  key: createHash("sha256").update(command).digest("hex"),
  runner: "DONT_STORE_FROM_LEDGER",
  status: "passed",
  exitCode: 0,
  digest: "a".repeat(64),
  ...changes
});
let db: DaemonDatabase;
let sqlite: typeof import("../db/sqlite.js");
let store: MemoryCandidateStore;
let count = 0;

beforeAll(async () => {
  sqlite = await import("../db/sqlite.js");
});
beforeEach(() => {
  db?.db.close();
  db = new sqlite.DaemonDatabase(path.join(home, `test-${++count}.db`));
  store = new MemoryCandidateStore(db, () => true);
  db.addProject(project, "Project");
  db.addProject(otherProject, "Another project");
});
afterAll(() => {
  db?.db.close();
  sqlite?.daemonDb.db.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function win(id: string, options: {
  task?: Partial<Parameters<DaemonDatabase["createTask"]>[0]>;
  evidence?: string;
  status?: string;
  checks?: ReturnType<typeof check>[];
  attachments?: string[];
  noCheckpoint?: boolean;
  revisionProof?: Record<string, unknown>;
} = {}) {
  const workspacePath = options.task?.workspacePath ?? project;
  db.createTask({ id, prompt: "Do not read or store user prompt", workspacePath, status: "running", ...options.task });
  db.db.prepare("UPDATE tasks SET status = ?, round = 2 WHERE id = ?").run(options.status ?? "completed", id);
  db.db.prepare("INSERT INTO task_rounds (task_id, round, execution) VALUES (?, 2, ?)")
    .run(id, JSON.stringify({ prompt: "No model prose", attachmentIds: options.attachments ?? [] }));
  const attemptId = id + "-attempt";
  db.db.prepare("INSERT INTO task_attempts (id, task_id, round, status, receipt_json, updated_at) VALUES(?,?,2,?,?,0)")
    .run(attemptId, id, options.status ?? "completed", JSON.stringify({
      status: options.status ?? "completed", evidence: options.evidence ?? "executor",
      checks: options.checks ?? [check("pnpm test")], ...options.revisionProof
    }));
  if (!options.noCheckpoint) db.db.prepare("INSERT INTO task_checkpoints (task_id, round, attempt_id, scope, updated_at) VALUES(?,2,?,'private',0)")
    .run(id, attemptId);
  return { owner, taskId: id, round: 2, attemptId, projectCreatedAt: db.getProject(workspacePath)?.createdAt ?? -1, canContribute: () => true };
}

describe("reviewable local task memory", () => {
  it("stages only exact successful recipes, never raw commands, runner metadata or prompts; accepts edited text only after review", () => {
    const run = win("task_won", { checks: [
      check("pnpm run test"), check("pnpm test"), check("pnpm test -- --secret sk-project"), check("npm run build", { digest: undefined })
    ] });
    expect(store.stage(run)).toBe(1);
    expect(store.stage(run)).toBe(0);
    expect(db.memoryContextCandidates(project, undefined, { query: "pnpm test" })).toEqual([]);
    expect(store.list(owner, otherProject)).toEqual([]);
    expect(store.list("other-account")).toEqual([]);
    const [candidate] = store.list(owner, project);
    expect(candidate).toMatchObject({
      scope: "project", sourceTaskId: "task_won", sourceRound: 2, evidence: { kind: "verification-command", check: "pnpm test" }, revision: 1
    });
    expect(JSON.stringify(candidate)).not.toMatch(/secret|prompt|runner|taskCreatedAt|项目根目录/iu);
    expect(() => store.approve(owner, candidate.id, candidate.revision + 1, candidate.content)).toThrow(/刷新/);
    expect(() => store.approve("other-account", candidate.id, candidate.revision, candidate.content)).toThrow(/刷新/);
    expect(() => store.approve(owner, candidate.id, candidate.revision, "API key: example-credential")).toThrow(/敏感凭证/);
    expect(store.list(owner)).toHaveLength(1);
    const approved = store.approve(owner, candidate.id, candidate.revision, "在 Web 工作区先运行 pnpm test");
    expect(approved).toMatchObject({ scope: "project", source: "manual", sourceTaskId: "task_won", pinned: false });
    expect(db.memoryContextCandidates(project, undefined, { query: "pnpm test" }).map(item => item.id)).toEqual([approved.id]);
    expect(db.memoryContextCandidates(otherProject)).toEqual([]);
    expect(store.list(owner)).toEqual([]);
    expect(() => store.reject(owner, candidate.id, candidate.revision)).toThrow(/刷新/);
    expect(db.deleteMemory(approved.id)).toBe(true);
    expect(store.stage(win("later"))).toBe(0);
  });

  it("atomically supersedes only a still-current unpinned same-project memory, preserves history, and never resurrects it", () => {
    const old = db.addMemory({ id: "old", scope: "project", projectPath: project, content: "Use the old check" });
    const foreign = db.addMemory({ id: "foreign", scope: "project", projectPath: otherProject, content: "Other project" });
    const pinned = db.addMemory({ id: "pinned", scope: "project", projectPath: project, pinned: true, content: "项目规则：检查" });
    const verifiedRevision = "a1".repeat(20);
    expect(store.stage(win("replacement", { revisionProof: {
      checkedCommit: true, delivery: "task_branch", commitSha: verifiedRevision
    } }))).toBe(1);
    const [candidate] = store.list(owner, project);
    const approve = (id: string, updatedAt: number) => store.approve(owner, candidate.id, candidate.revision, candidate.content, { id, updatedAt });
    expect(() => approve(foreign.id, foreign.updatedAt)).toThrow(/同项目/);
    expect(() => approve(pinned.id, pinned.updatedAt)).toThrow(/未置顶/);
    expect(db.updateMemory(old.id, "Update the old check")).toBe(true);
    expect(() => approve(old.id, old.updatedAt)).toThrow(/刷新/);
    expect(store.list(owner)).toEqual([candidate]);
    expect(db.listMemories()).toHaveLength(3);
    const saved = approve(old.id, db.getMemory(old.id)!.updatedAt);
    expect(saved.provenance).toMatchObject({ historicalCheck: "pnpm test", edited: false,
      sources: [{ id: "replacement", verifiedRevision }] });
    expect(db.getMemory(old.id)?.provenance).toMatchObject({ supersededBy: saved.id });
    expect(db.memoryContextCandidates(project, undefined, { query: "Update the old check" }).map(row => row.id)).not.toContain(old.id);
    expect(db.updateMemory(old.id, { pinned: true })).toBe(false);
    db.deleteMemory(saved.id);
    expect(db.getMemory(old.id)?.provenance).toMatchObject({ supersededAt: expect.any(Number), supersededBy: null });
    expect(db.memoryContextCandidates(project).map(row => row.id)).not.toContain(old.id);
  });

  it("does not label an unbound commit as verified and marks approved edits", () => {
    expect(store.stage(win("revision", { revisionProof: { commitSha: "b".repeat(40), delivery: "task_branch" } }))).toBe(1);
    const [candidate] = store.list(owner);
    const row = store.approve(owner, candidate.id, candidate.revision, candidate.content);
    expect(row.provenance?.sources?.[0].verifiedRevision).toBeUndefined();
    db.updateMemory(row.id, "Changed validation guidance");
    expect(db.getMemory(row.id)?.provenance?.edited).toBe(true);
    db.removeProject(project);
    expect(db.getMemory(row.id)?.provenance).toMatchObject({ historicalCheck: "pnpm test" });
    expect(db.getMemory(row.id)?.provenance?.sources).toBeUndefined();
    expect(db.getMemory(row.id)?.sourceTaskId).toBeNull();
  });

  it("rejects truncated, edited and over-limit V1 approvals without consuming evidence", () => {
    expect(store.stage(win("legacy"))).toBe(1);
    const [candidate] = store.list(owner);
    const legacy = (content: string) => store.approve(owner, candidate.id, candidate.revision, content, undefined, true);
    expect(() => legacy(candidate.content.slice(0, -1))).toThrow(/完整原文/);
    expect(() => legacy(candidate.content + " ")).toThrow(/完整原文/);
    const long = "甲".repeat(499) + "🎉";
    db.db.prepare("UPDATE memory_candidates SET content=? WHERE id=?").run(long, candidate.id);
    expect(() => legacy(long.slice(0, 499))).toThrow(/500/);
    expect(() => legacy(long)).toThrow(/500/);
    expect(db.db.prepare("SELECT content,state,revision FROM memory_candidates WHERE id=?").get(candidate.id))
      .toEqual({ content: long, state: "pending", revision: candidate.revision });
    expect(db.listMemories()).toEqual([]);
    const blocked = new MemoryCandidateStore(db, () => false);
    expect(() => blocked.approve(owner, candidate.id, candidate.revision, long, undefined, true)).toThrow(/来源已变化/);
    db.db.prepare("UPDATE memory_candidates SET content=? WHERE id=?").run(candidate.content, candidate.id);
    expect(legacy(candidate.content).content).toEqual(candidate.content);
  });

  it("will not approve a stale receipt or reuse an old grant after off then on", () => {
    expect(store.stage(win("disputed", { checks: [check("pnpm test"), check("pnpm run test", { exitCode: 1 })] }))).toBe(0);
    const source = win("revoked");
    db.db.prepare("INSERT INTO task_memory_policy(task_id,contribute) VALUES(?,1)").run(source.taskId);
    expect(store.stage(source)).toBe(1);
    const [pending] = store.list(owner);
    const accept = () => store.approve(owner, pending.id, pending.revision, pending.content);
    const receipt = db.db.prepare("UPDATE task_attempts SET receipt_json=json_set(receipt_json,'$.checks[0].exitCode',?) WHERE id=?");
    receipt.run(1, source.attemptId);
    expect(store.list(owner)).toEqual([]);
    expect(accept).toThrow(/刷新/);
    receipt.run(0, source.attemptId);
    const flip = db.db.prepare("UPDATE task_memory_policy SET contribute=?,contribution_version=contribution_version+1 WHERE task_id=?");
    flip.run(0, source.taskId);
    flip.run(1, source.taskId);
    expect(accept).toThrow(/刷新/);
    expect(store.list(owner)).toEqual([]);
    expect(db.listMemories()).toEqual([]);
    expect(store.stage(win("next"))).toBe(1);
  });

  it("does not misrepresent an edited decision as independently verified", () => {
    const source = win("edited", { revisionProof: { checkedCommit: true, delivery: "task_branch", commitSha: "a".repeat(40) } });
    expect(store.stage(source)).toBe(1);
    const [pending] = store.list(owner);
    const changed = "订单同步流程".repeat(100);
    const approved = store.approve(owner, pending.id, pending.revision, changed);
    expect(approved.content).toBe(changed);
    expect(approved.provenance?.edited).toBe(true);
    expect(approved.provenance?.historicalCheck).toBeUndefined();
    expect(approved.provenance?.sources?.[0].verifiedRevision).toBeUndefined();
  });

  it("rejects unsafe or stale scope, run, input, and receipt states before any proposal can appear", () => {
    const unauthorized = [
      win("group", { task: { groupId: "group" } }),
      win("bot", { task: { botId: "bot" } }),
      win("worker", { task: { workerId: "worker" } }),
      win("child", { task: { parentTaskId: "parent" } }),
      win("external", { task: { untrustedEvent: true } }),
      win("attachments", { attachments: ["secret-doc"] }),
      win("other-roots", { task: { extraRoots: [otherProject] } }),
      win("failed", { status: "failed" }),
      win("unchecked", { checks: [check("pnpm test", { status: "blocked" })] }),
      win("stale", { checks: [check("pnpm test", { status: "stale" })] }),
      win("manual", { evidence: "user_review" }),
      win("missing-checkpoint", { noCheckpoint: true }),
      win("missing-project", { task: { workspacePath: path.join(home, "unregistered") } }),
      { ...win("revoked"), canContribute: () => false },
      { ...win("project-readded"), projectCreatedAt: -1 },
      { ...win("unknown-check"), attemptId: "wrong" },
      { ...win("first"), round: 1 }
    ];
    for (const run of unauthorized) expect(store.stage(run), run.taskId).toBe(0);
    expect(store.list(owner)).toEqual([]);
  });

  it("persists rejection through restart, drops revised sources, and does not share pending proposals across owners", () => {
    const first = win("first-task");
    expect(store.stage(first)).toBe(1);
    const [pending] = store.list(owner);
    expect(store.reject(owner, pending.id, pending.revision)).toEqual({ rejected: true });
    const reopened = new sqlite.DaemonDatabase((db.db as { name: string }).name);
    try {
      const next = new MemoryCandidateStore(reopened, () => true);
      expect(next.stage(win("second-task"))).toBe(0);
      expect(next.stage(win("different-project", { task: { workspacePath: otherProject } }))).toBe(1);
      expect(next.list(owner)[0]?.projectPath).toBe(otherProject);
    } finally { reopened.db.close(); }
    const another = win("revocable", { checks: [check("cargo test")] });
    expect(store.stage(another)).toBe(1);
    const candidate = store.list(owner, project)[0];
    const blocked = new MemoryCandidateStore(db, () => false);
    expect(blocked.list(owner, project)).toEqual([]);
    expect(() => blocked.approve(owner, candidate.id, candidate.revision, candidate.content)).toThrow(/刷新/);
    db.db.prepare("DELETE FROM task_checkpoints WHERE task_id = ?").run(another.taskId);
    expect(store.list(owner, project)).toEqual([]);
    expect(() => store.approve(owner, candidate.id, candidate.revision, candidate.content)).toThrow(/刷新/);
    expect(store.stage(another)).toBe(0);
    db.removeProject(otherProject);
    expect(store.list(owner)).toEqual([]);
  });
});
