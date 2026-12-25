import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { RunTaskContract } from "@myagent/protocol-sdk";
import { WorkspaceChecks } from "../orchestrator/workspace-checks.js";
import { runContractTools } from "../orchestrator/run-contract.js";
import type { WorktreeInfo } from "../sandbox/git-worktree.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-run-accept-"));
let db: typeof import("../db/sqlite.js").daemonDb;
let hub: any;
let candidates: typeof import("../system/run-candidates.js");
let settlement: typeof import("../system/task-settlement.js");
let trees: typeof import("../sandbox/git-worktree.js");
let delivery: typeof import("../system/worktree-delivery.js");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const checks = ["git diff --check", "git diff --cached --check", "npm test"];

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "test.db"));
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(home, "gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  const { createTestRuntime } = await import("../testing/daemon-runtime.js");
  candidates = await import("../system/run-candidates.js");
  settlement = await import("../system/task-settlement.js");
  trees = await import("../sandbox/git-worktree.js");
  delivery = await import("../system/worktree-delivery.js");
  // Keep orchestration, worktree creation, host checks and terminal receipts real.
  // The only omitted layer is remote model/network execution.
  hub = createTestRuntime();
  Object.assign(hub.events, { broadcast: vi.fn(), emit: vi.fn() });
  Object.assign(hub.workers, { emitWorkerStatus: vi.fn(), workerView: vi.fn() });
  hub.tasks.lifecycle.launchTask = vi.fn(() => "running");
}, 30_000);

afterAll(() => { db?.db.close(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

function fixture(id: string) {
  const root = path.join(home, id);
  fs.mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Ocira Test");
  git(root, "config", "user.email", "test@invalid");
  fs.writeFileSync(path.join(root, "base.txt"), "base\n");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", private: true, scripts: { test: "node tests/export.cjs" } }));
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  const baseline = git(root, "rev-parse", "HEAD");
  db.createRun({ id, objective: "Export with tests", projectPath: root });
  const run = db.getRun(id)!;
  const add = (suffix: string, contract: RunTaskContract, parents: string[], spec = suffix) => {
    const deps = parents.map(p => id + p);
    db.createRunTask({ id: id + suffix, runId: id, spec, deps,
      ...candidates.createRunContract(run, contract, deps, spec) });
  };
  add("A", { kind: "interface" }, [], "export(value): null => empty, strings => original, otherwise TypeError");
  add("B", { kind: "candidate", writePaths: ["src"], checks: [checks[0]] }, ["A"]);
  add("C", { kind: "candidate", writePaths: ["tests"], checks: [checks[1]] }, ["A"]);
  add("D", { kind: "integration", checks: [checks[2]] }, ["B", "C"]);
  const row = (suffix: string) => db.getRunTask(id + suffix)!;
  const start = (suffix: string) => {
    const node = row(suffix);
    expect(node.status, node.note ?? suffix).toBe("dispatched");
    const taskId = node.task_id!;
    const attemptId = settlement.beginAttempt(taskId, 1, hub.workers.workerCurrentInstruction.get(node.worker_id));
    const info: WorktreeInfo = hub.tasks.worktrees.materializeTaskWorktree(db.getTask(taskId)!);
    const task = () => db.getTask(taskId)!;
    const ledger = new WorkspaceChecks([info.worktreePath]);
    const write = (name: string, content: string) => {
      const file = path.join(info.worktreePath, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    const verify = async (command: string) => ledger.observe("pty.execCommand", { command }, async () => {
      const [, ...args] = command.split(" ");
      try {
        const output = command === "npm test"
          ? execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["test"], {
              cwd: info.worktreePath, stdio: "pipe", encoding: "utf8", shell: process.platform === "win32", timeout: 10_000
            })
          : git(info.worktreePath, ...args);
        return { output, exitCode: 0 };
      }
      catch { return { output: "check failed", exitCode: 1 }; }
    });
    const settle = async () => settlement.settleAttempt(task(), {
      attemptId, status: "completed", commit: true, checks: await ledger.verify(),
      checkedRevision: trees.reviewWorktree(info), transcript: { content: "all done" }
    });
    return { task, info, write, verify, settle };
  };
  return { root, add, row, baseline, start, pump: () => hub.tasks.runs.pumpRun(id) };
}

const impl = "module.exports = v => { if (v == null) return ''; if (typeof v !== 'string') throw new TypeError(); return v; };\n";
const cases = "const f = require('../src/export.cjs'), a = require('node:assert'); a.equal(f('text'), 'text'); a.equal(f(null), ''); a.throws(() => f(9), TypeError);\n";

async function pair(id: string) {
  const project = fixture(id);
  await project.pump();
  const b = project.start("B"), c = project.start("C");
  expect(project.row("D").status).toBe("pending");
  expect(b.info.worktreePath).not.toBe(c.info.worktreePath);
  b.write("src/export.cjs", impl);
  c.write("tests/export.cjs", cases);
  expect(fs.existsSync(path.join(c.info.worktreePath, "src/export.cjs"))).toBe(false);
  await Promise.all([b.verify(checks[0]), c.verify(checks[1])]);
  expect((await b.settle())?.status).toBe("completed");
  await project.pump();
  expect(project.row("D").status).toBe("pending");
  expect((await c.settle())?.status).toBe("completed");
  expect(await c.settle()).toBeUndefined();
  await project.pump();
  return { ...project, b, c };
}

it("A → parallel B/C → D reruns every check and only explicit delivery changes the original index", async () => {
  const { start, row, root, baseline, b, c } = await pair("accept");
  const d = start("D");
  expect(candidates.readContract(row("D"))).toEqual({ kind: "integration", checks });
  expect(() => delivery.applyTaskWorktree(b.task(), b.info, "squash")).toThrow(/组合验收/);
  const cwd = d.info.worktreePath;
  execFileSync(process.execPath, ["tests/export.cjs"], { cwd });
  const serial = trees.createWorktree(root, "serial");
  for (const [file, data] of [["src/export.cjs", impl], ["tests/export.cjs", cases]]) {
    fs.mkdirSync(path.join(serial.worktreePath, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(serial.worktreePath, file), data);
  }
  expect(trees.reviewWorktree(serial).tree).toBe(trees.reviewWorktree(d.info).tree);
  for (const command of checks) await d.verify(command);
  expect((await d.settle())?.status).toBe("completed");
  expect(candidates.runEvidence(row("D"))).toMatchObject({ baseRef: baseline, passedChecks: 3, totalChecks: 3,
    inputs: [{ version: git(b.info.worktreePath, "rev-parse", "HEAD") }, { version: git(c.info.worktreePath, "rev-parse", "HEAD") }] });
  expect(git(root, "status", "--porcelain")).toBe("");
  expect(git(root, "rev-parse", "HEAD")).toBe(baseline);
  b.write("src/export.cjs", "newer draft\n");
  expect(() => delivery.applyTaskWorktree(d.task(), d.info, "squash")).toThrow(/核验/);
  b.write("src/export.cjs", impl);
  git(root, "switch", "-q", "-c", "elsewhere");
  expect(() => delivery.applyTaskWorktree(d.task(), d.info, "squash")).toThrow(/branch/);
  git(root, "switch", "-q", "main");
  fs.writeFileSync(path.join(root, "base.txt"), "user draft\n");
  expect(() => delivery.applyTaskWorktree(d.task(), d.info, "squash")).toThrow(/未提交/);
  git(root, "add", "base.txt");
  expect(() => delivery.applyTaskWorktree(d.task(), d.info, "squash")).toThrow(/未提交/);
  expect(git(root, "show", ":base.txt")).toBe("user draft");
  git(root, "restore", "--source=HEAD", "--staged", "--worktree", "--", "base.txt");
  expect(delivery.applyTaskWorktree(d.task(), d.info, "squash").result.applied).toBe(true);
  expect(git(root, "write-tree")).toBe(git(cwd, "rev-parse", "HEAD^{tree}"));
  expect(git(root, "rev-parse", "HEAD")).toBe(baseline);
  expect(() => delivery.applyTaskWorktree(d.task(), d.info, "squash")).toThrow(/重复/);
}, 30_000);

it("refuses stale receipts, overlapping scopes, and out-of-scope writes while retaining both drafts", async () => {
  const { row, start, pump, root, add } = fixture("failed");
  add("E", { kind: "candidate", writePaths: ["Src/a"], checks: [checks[0]] }, ["A"]);
  expect(() => add("F", { kind: "integration", checks: [] }, ["B", "E"])).toThrow(/重叠/);
  expect(() => add("G", { kind: "integration", checks: [] }, ["B", "B"])).toThrow(/重复/);
  expect(() => add("H", { kind: "candidate", writePaths: ["other"], checks: ["git diff --check && echo pass"] }, ["A"])).toThrow(/检查/);
  await pump();
  expect(row("E").status).toBe("ready");
  const b = start("B"), c = start("C");
  b.write("bad", "oops");
  await b.verify(checks[0]);
  c.write("tests/c", "first");
  await c.verify(checks[1]);
  c.write("tests/c", "stale");
  expect((await b.settle())?.status).toBe("failed");
  expect((await c.settle())?.status).toBe("failed");
  expect(row("B").note).toContain("写入范围");
  expect(row("C").note).toContain("不一致");
  await pump();
  expect(row("D").status).toBe("blocked");
  expect(row("D").task_id).toBeNull();
  expect(fs.readFileSync(path.join(b.info.worktreePath, "bad"), "utf8")).toBe("oops");
  expect(git(root, "status", "--porcelain")).toBe("");
}, 30_000);

it("cannot substitute one check, upstream proof or model text for full revalidation on D", async () => {
  const { start, row, root } = await pair("incomplete");
  const d = start("D");
  await d.verify(checks[2]);
  expect((await d.settle())?.status).toBe("failed");
  expect(row("D").note).toContain("完整检查");
  expect(git(d.info.worktreePath, "rev-parse", "HEAD")).toBe(d.info.baseRef);
  expect(() => delivery.applyTaskWorktree(d.task(), d.info, "squash")).toThrow();
  expect(git(root, "status", "--porcelain")).toBe("");
}, 30_000);

it("blocks changes to a combined tree even if every command ran after the change", async () => {
  const { start, row } = await pair("edited");
  const d = start("D");
  d.write("src/export.cjs", impl + "// unexpected change\n");
  for (const command of checks) await d.verify(command);
  expect((await d.settle())?.status).toBe("failed");
  expect(row("D").note).toContain("组合候选");
}, 30_000);

it("allows only explicit foreground checks in the isolated D tool catalog", async () => {
  const execute = vi.fn(async () => ({ exitCode: 0 }));
  const catalog = { pty_execCommand: { execute }, agent_create: { execute }, fs_writeFile: { execute } } as any;
  const tools = runContractTools(catalog, home, { kind: "integration", checks });
  expect(Object.keys(tools)).toEqual(["pty_execCommand"]);
  const call = tools.pty_execCommand!.execute!;
  const context = { toolCallId: "1", messages: [] };
  await call({ command: checks[0], background: true }, context);
  await call({ command: "git status" }, context);
  expect(execute).not.toHaveBeenCalled();
  await call({ command: checks[0] }, context);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("a divergent conflict never runs a destructive rollback or changes the user's index and files", () => {
  const { root } = fixture("conflict");
  const info = trees.createWorktree(root, "isolated-conflict");
  fs.writeFileSync(path.join(info.worktreePath, "base.txt"), "worker edit\n");
  fs.writeFileSync(path.join(root, "base.txt"), "user edit\n");
  git(root, "commit", "-am", "user");
  const state = trees.applicationTarget(root);
  const index = git(root, "write-tree");
  expect(() => trees.applyWorktreeToWorkspace(info, "review", "squash")).toThrow(/应用中止/);
  expect(trees.applicationTarget(root)).toEqual(state);
  expect(git(root, "write-tree")).toBe(index);
  expect(fs.readFileSync(path.join(root, "base.txt"), "utf8")).toBe("user edit\n");
  expect(fs.readFileSync(path.join(info.worktreePath, "base.txt"), "utf8")).toBe("worker edit\n");
});

it("keeps a successful sibling when the other fails a real check and does not start integration", async () => {
  const { start, row, pump } = fixture("partial");
  await pump();
  const b = start("B"), c = start("C");
  b.write("src/export.cjs", impl);
  c.write("tests/export.cjs", cases + "   \n");
  git(c.info.worktreePath, "add", "tests/export.cjs");
  await Promise.all([b.verify(checks[0]), c.verify(checks[1])]);
  expect((await b.settle())?.status).toBe("completed");
  expect((await c.settle())?.status).toBe("failed");
  await pump();
  expect(row("D").task_id).toBeNull();
  expect(row("D").status).toBe("blocked");
  expect(candidates.runEvidence(row("B"))?.commitSha).toBe(git(b.info.worktreePath, "rev-parse", "HEAD"));
  expect(git(c.info.worktreePath, "rev-parse", "HEAD")).toBe(c.info.baseRef);
}, 30_000);
