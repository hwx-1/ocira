import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { WorkerCliRuntime } from "../workers/cli-runtime.js";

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

function fixture(kind: "builtin" | "cli", taskId: string, run?: { runId: string; runTaskId: string }) {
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
  db.createWorker({ id: workerId, agentKind: kind, projectPath: root, taskId, worktreePath, branchName, baseRef, ...run });
  db.createTask({ id: taskId, workerId, prompt: "test", workspacePath: root, isolation: "worktree",
    worktreePath, branchName, baseRef, worktreeState: "active" });
  const { instruction } = db.enqueueWorkerInstruction(workerId, { prompt: "test" });
  db.markWorkerInstruction(instruction.id, { state: "running", round: 1, startedAt: Date.now() });

  // Run the real task, instruction and mailbox settlement without opening a server or PTY.
  const events: Record<string, unknown>[] = [];
  const record = (event: Record<string, unknown>) => events.push(event);
  const hub = Object.assign(Object.create(DaemonControlHub.prototype), {
    distributedTaskCallbacks: new Map(),
    activeTasks: new Map([[taskId, { started: true, preparationStarted: true }]]),
    workerCurrentInstruction: new Map([[workerId, instruction.id]]),
    pendingApprovals: new Map(), workerWaiters: new Map(),
    cliRuntime: { interrupt: () => true, stop: () => {} },
    keepAwake: { release: () => {} }, hasOnlineClients: () => true,
    broadcast: record, emit: record, emitWorkerStatus: () => {}, continueWorkerInstructions: vi.fn()
  });
  function finish(status: "completed" | "cancelled" | "failed" | "waiting_input") {
    if (status === "waiting_input") hub.activeTasks.get(taskId).input = { requestId: "e6b7a21e-8c22-49e9-a572-fcf302ca63ce", round: 1,
      sections: [{ nodeId: "node", questions: [{question: "选择哪一个目录？"}] }] };
    if (kind === "builtin") hub.finishTask(taskId, status);
    else if (status === "cancelled") hub.stopWorker(workerId);
    else hub.settleCliRound(workerId, instruction.id, 1, status,
      status === "completed" ? { reviewed: worktrees.reviewWorktree(info) } : {});
  }
  return { info, finish, events, instructionId: instruction.id, hub, workerId };
}

it.each([
  ["quiet", "idle", ""],
  ["question", "idle", "Waiting for input: continue?"],
  ["failure", "idle", "FAIL: tests did not pass"],
  ["timeout", "timed_out", ""],
  ["exit", "exit", ""]
] as const)("CLI %s cannot prove success, commit a draft or unlock a dependent task", async (name, outcome, buffer) => {
  const taskId = "cli_" + name;
  const runId = "run_" + name;
  const runTaskId = "upstream_" + name;
  const dependent = "dependent_" + name;
  db.createRun({ id: runId, objective: "test" });
  db.createRunTask({ id: runTaskId, runId, spec: "edit" });
  db.createRunTask({ id: dependent, runId, spec: "publish", deps: [runTaskId] });
  const { info, events, instructionId, hub, workerId } = fixture("cli", taskId, { runId, runTaskId });
  db.updateRunTask(runTaskId, { status: "dispatched", workerId, taskId });
  hub.runPumping = new Set();
  hub.dispatchRunTask = vi.fn(() => db.updateRunTask(dependent, { status: "dispatched" }));

  // Exercise the real idle detector with the same silence after very different terminal output.
  hub.cliRuntime = new WorkerCliRuntime(() => {});
  if (outcome !== "exit") {
    hub.cliRuntime.sessions.set(workerId, {
      info: { workerId, lastOutputAt: Date.now() - 60_000, exitCode: null, outputBytes: buffer.length }, buffer
    });
  }
  if (outcome === "timed_out") hub.cliRuntime.waitForIdle = async () => "timed_out";
  await hub.watchCliTurn(workerId, instructionId, 1);

  expect.soft(db.getTask(taskId)?.status).not.toBe("completed");
  expect.soft(db.getWorkerInstruction(instructionId)?.state).not.toBe("done");
  expect.soft(db.getRunTask(runTaskId)?.status).not.toBe("completed");
  expect.soft(hub.dispatchRunTask).not.toHaveBeenCalled();
  expect.soft(events.some(e => e.type === "worktree.committed" || e.status === "completed" || e.status === "done")).toBe(false);
  expect.soft(db.findMailboxByRequestId("worker_done:" + instructionId, "coordinator")?.subject ?? "").not.toContain("轮完成");
  expect.soft(git(info.worktreePath, "rev-parse", "HEAD")).toBe(info.baseRef);
  expect(git(info.worktreePath, "status", "--porcelain")).toBe("?? draft.txt");
  if (outcome !== "idle") {
    expect(db.getTask(taskId)?.status).not.toBe("running");
    expect(db.getWorkerInstruction(instructionId)?.state).not.toBe("running");
  }
}, 30_000);

it.each(["accept", "reject", "changed", "resumed", "exit"] as const)(
  "requires an explicit review of this CLI instruction and its unchanged tree (%s)", async (choice) => {
    const taskId = "review_" + choice;
    const { hub, workerId, instructionId, info, events } = fixture("cli", taskId);
    const screen = { workerId, lastOutputAt: Date.now() - 3000, outputBytes: 10 };
    hub.cliRuntime = new WorkerCliRuntime(() => {});
    hub.cliRuntime.sessions.set(workerId, { info: screen, buffer: "done" });
    const approval = vi.fn(async () => {
      if (choice === "changed") fs.appendFileSync(path.join(info.worktreePath, "draft.txt"), "later edit\n");
      if (choice === "resumed") {
        screen.outputBytes++;
        screen.lastOutputAt = Date.now();
        hub.cliRuntime.waitForIdle = async () => "timed_out";
      }
      if (choice === "exit") hub.cliRuntime.sessions.delete(workerId);
      return { approved: choice !== "reject" };
    });
    hub.requestApproval = approval;
    await hub.watchCliTurn(workerId, instructionId, 1);
    await vi.waitFor(() => expect(approval).toHaveBeenCalledTimes(1), { timeout: 8_000 });
    expect(approval).toHaveBeenCalledWith(expect.objectContaining({
      actionType: "terminal.complete", taskId, riskLevel: "high",
      payload: expect.objectContaining({ workerId, instructionId, round: 1 })
    }));
    const accepted = choice === "accept";
    await vi.waitFor(() => expect(db.getWorkerInstruction(instructionId)?.state).not.toBe("running"), { timeout: 15_000 });
    expect(db.getTask(taskId)?.status === "completed").toBe(accepted);
    expect(git(info.worktreePath, "rev-parse", "HEAD") !== info.baseRef).toBe(accepted);
    if (!accepted) {
      expect(git(info.worktreePath, "status", "--porcelain")).toBe("?? draft.txt");
      expect(hub.continueWorkerInstructions).not.toHaveBeenCalled();
    }
    expect(events.filter(e => e.type === "worktree.committed")).toHaveLength(accepted ? 1 : 0);
    if (accepted) expect(events).toContainEqual(expect.objectContaining({type:"task.finished", evidence:"user_review"}));
  }, 45_000
);

it("a retried worker.override request never interrupts the replacement or revives the old round", async () => {
  const taskId = "cli_override";
  const { hub, workerId, instructionId, events } = fixture("cli", taskId);
  hub.cliRuntime.interrupt = vi.fn(() => true);
  const request = {prompt: "use the new files", requestId: "same-request"};
  const first = await hub.overrideWorker(workerId, request);
  const replacement = first.instruction.id;
  expect(db.getWorkerInstruction(instructionId)?.state).toBe("overridden");
  expect(db.getTask(taskId)?.status).toBe("cancelled");
  expect(events.some(e => e.type === "worktree.committed")).toBe(false);
  const count = events.length;
  const second = await hub.overrideWorker(workerId, request);
  expect(second.instruction.id).toBe(replacement);
  expect(second.interrupted).toBe(false);
  expect(hub.cliRuntime.interrupt).toHaveBeenCalledTimes(1);
  expect(events).toHaveLength(count);
  expect(db.getWorkerInstruction(replacement)?.state).toBe("queued");
}, 30_000);

it("ignores a late CLI idle signal after a replacement instruction starts", async () => {
  const taskId = "cli_stale";
  const { info, events, instructionId, hub, workerId } = fixture("cli", taskId);
  let signalIdle!: () => void;
  hub.cliRuntime.waitForIdle = () => new Promise(resolve => { signalIdle = () => resolve("idle"); });
  const watching = hub.watchCliTurn(workerId, instructionId, 1);
  db.markWorkerInstruction(instructionId, { state: "overridden", finishedAt: Date.now() });
  const { instruction: next } = db.enqueueWorkerInstruction(workerId, { prompt: "replacement" });
  db.markWorkerInstruction(next.id, { state: "running", round: 2, startedAt: Date.now() });
  hub.workerCurrentInstruction.set(workerId, next.id);
  signalIdle();
  await watching;
  expect(db.getTask(taskId)?.status).toBe("running");
  expect(db.getWorkerInstruction(instructionId)?.state).toBe("overridden");
  expect(db.getWorkerInstruction(next.id)?.state).toBe("running");
  expect(hub.workerCurrentInstruction.get(workerId)).toBe(next.id);
  expect(events.some(e => ["worker.instruction_finished", "task.finished", "worktree.committed"].includes(String(e.type)))).toBe(false);
  expect(git(info.worktreePath, "rev-parse", "HEAD")).toBe(info.baseRef);
}, 30_000);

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

it.each(["squash", "merge", "rebase"] as const)("recovers a completed manual %s application without replaying Git", async strategy => {
  const { applyTaskWorktree, prepareApplicationRecovery } = await import("../system/worktree-delivery.js");
  const taskId = "receipt_" + strategy;
  const { info, finish } = fixture("builtin", taskId);
  finish("completed");
  const task = db.getTask(taskId)!;
  db.db.exec("CREATE TEMP TRIGGER fail_apply BEFORE INSERT ON task_events WHEN json_extract(NEW.event_json,'$.type')='worktree.applied' BEGIN SELECT RAISE(ABORT,'apply failed'); END");
  try {
    expect(() => applyTaskWorktree(task, info, strategy)).toThrow("apply failed");
  } finally { db.db.exec("DROP TRIGGER fail_apply"); }
  const head = git(info.repoRoot, "rev-parse", "HEAD");
  const status = git(info.repoRoot, "status", "--porcelain");
  expect(db.getTask(taskId)?.worktreeState).toBe("active");
  expect(git(info.repoRoot, "show", ":draft.txt")).toBe("partial work");
  expect(() => applyTaskWorktree(task, info, strategy)).toThrow(/核对/);
  expect(prepareApplicationRecovery().map(recover => recover()).filter(Boolean)).toHaveLength(1);
  expect(prepareApplicationRecovery()).toEqual([]);
  expect(db.getTask(taskId)?.worktreeState).toBe("applied");
  expect(git(info.repoRoot, "rev-parse", "HEAD")).toBe(head);
  expect(git(info.repoRoot, "status", "--porcelain")).toBe(status);
  expect(db.getAllTaskEvents(taskId).filter(r => r.event.type === "worktree.applied")).toHaveLength(1);
}, 60_000);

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

it("cannot turn a late CLI review into success once the branch has been applied", () => {
  const { info, finish, events } = fixture("cli", "late_review");
  db.setTaskWorktreeState("late_review", "applied");
  finish("completed");
  expect(db.getTask("late_review")?.status).toBe("failed");
  expect(git(info.worktreePath, "rev-parse", "HEAD")).toBe(info.baseRef);
  expect(events.some(e => e.type === "worktree.committed")).toBe(false);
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
