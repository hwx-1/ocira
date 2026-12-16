import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-worktree-completion-"));
let db: typeof import("../db/sqlite.js").daemonDb;
let DaemonControlHub: typeof import("./ws-server.js").DaemonControlHub;
let worktrees: typeof import("../sandbox/git-worktree.js");

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "test.db"));
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(home, "gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  ({ DaemonControlHub } = await import("./ws-server.js"));
  worktrees = await import("../sandbox/git-worktree.js");
}, 30_000);

afterAll(() => {
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function fixture(kind: "builtin" | "cli", taskId: string) {
  const root = path.join(home, taskId);
  fs.mkdirSync(root);
  git(root, "init", "-q");
  git(root, "config", "user.name", "Ocira Test");
  git(root, "config", "user.email", "test@invalid");
  git(root, "commit", "--allow-empty", "-qm", "base");
  const workerId = "worker_" + taskId;
  const info = worktrees.createWorktree(root, workerId);
  const { worktreePath, baseRef, branch: branchName } = info;
  fs.writeFileSync(path.join(worktreePath, "draft.txt"), "partial work\n");
  db.createWorker({ id: workerId, agentKind: kind, projectPath: root, taskId, worktreePath, branchName, baseRef });
  db.createTask({ id: taskId, workerId, prompt: "test", workspacePath: root, isolation: "worktree",
    worktreePath, branchName, baseRef, worktreeState: "active" });
  const { instruction } = db.enqueueWorkerInstruction(workerId, { prompt: "test" });
  db.markWorkerInstruction(instruction.id, { state: "running", round: 1, startedAt: Date.now() });

  // Run the real task, instruction and mailbox settlement without opening a server or PTY.
  const events: Record<string, unknown>[] = [];
  const record = (event: Record<string, unknown>) => events.push(event);
  const hub = Object.assign(Object.create(DaemonControlHub.prototype), {
    activeTasks: new Map([[taskId, { started: true, preparationStarted: true }]]),
    workerCurrentInstruction: new Map([[workerId, instruction.id]]),
    pendingApprovals: new Map(), workerWaiters: new Map(),
    cliRuntime: { interrupt: () => true, stop: () => {} },
    keepAwake: { release: () => {} }, hasOnlineClients: () => true,
    broadcast: record, emit: record, emitWorkerStatus: () => {}, continueWorkerInstructions: () => {}
  });
  function finish(status: "completed" | "cancelled" | "failed" | "waiting_input") {
    if (kind === "builtin") hub.finishTask(taskId, status);
    else if (status === "cancelled") hub.stopWorker(workerId);
    else hub.settleCliRound(workerId, instruction.id, 1, status);
  }
  return { info, finish, events, instructionId: instruction.id, hub, workerId };
}

it("settles a CLI task if the process exits between approval and paste", async () => {
  const taskId = "cli_paste";
  const { info, events, instructionId, hub, workerId } = fixture("cli", taskId);
  hub.workerCurrentInstruction.clear();
  db.markWorkerInstruction(instructionId, { state: "queued" });
  hub.workerStarting = new Set();
  hub.requestApproval = async () => ({ approved: true });
  hub.cliRuntime.info = () => ({});
  hub.cliRuntime.paste = () => false;
  await hub.pumpCliWorker(db.getWorker(workerId));
  expect(db.getTask(taskId)?.status).toBe("failed");
  expect(db.getWorkerInstruction(instructionId)?.state).toBe("failed");
  expect(hub.workerCurrentInstruction.has(workerId)).toBe(false);
  expect(events.filter(e => e.type === "worker.instruction_finished")).toHaveLength(1);
  expect(events).toContainEqual(expect.objectContaining({ type: "task.finished", taskId, status: "failed" }));
  expect(git(info.worktreePath, "rev-parse", "HEAD")).toBe(info.baseRef);
}, 30_000);

it("leaves no running instruction behind when a CLI fails to launch", async () => {
  const { info, events, hub } = fixture("cli", "cli_start");
  let id = "";
  hub.cliRuntime.start = ({ workerId }: { workerId: string }) => {
    id = workerId;
    throw new Error("PTY unavailable");
  };
  await expect(hub.startCliWorker({ projectPath: info.repoRoot, command: ["fixture"], spec: "test" }))
    .rejects.toThrow("PTY unavailable");
  const worker = db.getWorker(id)!;
  expect(db.getTask(worker.task_id!)?.status).toBe("failed");
  expect(db.listWorkerInstructions(id)[0]?.state).toBe("failed");
  expect(hub.workerCurrentInstruction.has(id)).toBe(false);
  expect(worker.released_at).toBeTruthy();
  expect(events).toContainEqual(expect.objectContaining({ type: "task.finished", taskId: worker.task_id, status: "failed" }));
}, 30_000);

it.each([
  ["builtin", "failed"], ["builtin", "cancelled"], ["builtin", "waiting_input"],
  ["cli", "failed"], ["cli", "cancelled"]
] as const)("%s %s keeps the draft uncommitted and reviewable", (kind, status) => {
  const taskId = kind + "_" + status;
  const { info, finish, events } = fixture(kind, taskId);
  finish(status);
  expect(db.getTask(taskId)).toMatchObject({ status, worktreeState: "active" });
  expect(git(info.worktreePath, "rev-parse", "HEAD")).toBe(info.baseRef);
  expect(git(info.worktreePath, "status", "--porcelain")).toBe("?? draft.txt");
  expect(events.some(e => e.type === "worktree.committed")).toBe(false);
  expect(worktrees.worktreeDiff(info).diff).toContain("+partial work");
  if (status === "cancelled") {
    expect(worktrees.applyWorktreeToWorkspace(info, "explicit apply", "squash").applied).toBe(true);
    expect(git(info.repoRoot, "show", ":draft.txt")).toBe("partial work");
  }
}, 30_000);

it.each(["builtin", "cli"] as const)("%s reports a failed auto-commit before notifying the coordinator", kind => {
  const taskId = kind + "_locked";
  const { info, finish, events, instructionId } = fixture(kind, taskId);
  const lock = git(info.worktreePath, "rev-parse", "--git-path", "index.lock");
  fs.writeFileSync(path.resolve(info.worktreePath, lock), "");
  finish("completed");
  expect(db.getTask(taskId)?.status).toBe("failed");
  expect(db.getWorkerInstruction(instructionId)?.state).toBe("failed");
  expect(db.findMailboxByRequestId("worker_done:" + instructionId, "coordinator")?.subject).toContain("失败");
  expect(events).toContainEqual(expect.objectContaining({
    type: "task.finished", taskId, status: "failed", error: expect.stringContaining("工作树")
  }));
  expect(events.some(e => e.type === "worktree.committed")).toBe(false);
  expect(git(info.worktreePath, "rev-parse", "HEAD")).toBe(info.baseRef);
}, 30_000);

it("never commits a draft after the worktree was switched to a different branch", () => {
  const { info, finish, events } = fixture("builtin", "switched");
  git(info.worktreePath, "switch", "-c", "unrelated");
  finish("completed");
  expect(db.getTask("switched")?.status).toBe("failed");
  expect(git(info.worktreePath, "rev-parse", "HEAD")).toBe(info.baseRef);
  expect(git(info.worktreePath, "status", "--porcelain")).toBe("?? draft.txt");
  expect(events.some(e => e.type === "worktree.committed")).toBe(false);
}, 30_000);

it.each(["builtin", "cli"] as const)("%s commits a successful task only to its worktree branch", kind => {
  const taskId = kind + "_completed";
  const { info, finish, events } = fixture(kind, taskId);
  finish("completed");
  expect(db.getTask(taskId)?.status).toBe("completed");
  expect(git(info.worktreePath, "show", "HEAD:draft.txt")).toBe("partial work");
  expect(git(info.repoRoot, "rev-parse", "HEAD")).toBe(info.baseRef);
  expect(events).toContainEqual(expect.objectContaining({ type: "worktree.committed", taskId, changedFiles: 1 }));
}, 30_000);
