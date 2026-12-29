import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RpcRequestSchema } from "@myagent/protocol-sdk";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskRpcContext } from "./rpc.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-task-runtime-"));
let db: typeof import("../../db/sqlite.js").daemonDb;
let createTestRuntime: typeof import("../../testing/daemon-runtime.js").createTestRuntime;

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "runtime.db"));
  ({ daemonDb: db } = await import("../../db/sqlite.js"));
  ({ createTestRuntime } = await import("../../testing/daemon-runtime.js"));
}, 30_000);

afterAll(() => {
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function fixture() {
  // Use the daemon's actual wiring without opening sockets or starting background services.
  const keepAwake = { acquire: vi.fn(), release: vi.fn() };
  const broadcast = vi.fn();
  const hub = createTestRuntime();
  Object.assign(hub.terminal, { keepAwake });
  Object.assign(hub.events, { broadcast, emit: vi.fn() });
  const runtime: TaskRuntime = hub.tasks;
  const connection = {};
  async function call(method: string, params: Record<string, unknown> = {}) {
    const reply = vi.fn();
    const rpc: TaskRpcContext = {
      method, params, connection, stdio: false, remote: false, clientOwner: () => undefined, reply,
      reviewBotResult: vi.fn()
    };
    await runtime.routes.get(method)!(rpc);
    expect(reply).toHaveBeenCalledTimes(1);
    return reply.mock.calls[0][0];
  }
  return { runtime, keepAwake, broadcast, call };
}

it("registers exactly the SDK task, Run, approval, worktree and distributed queue methods", () => {
  const { runtime } = fixture();
  const methods = RpcRequestSchema.shape.method.options.filter(method =>
    /^(task|run|approval|worktree|queue\.distributed)\./.test(method));
  expect([...runtime.routes.keys()].sort()).toEqual(methods.sort());
});

it("cancels a queued attempt once, rejects its pending approval and returns the slot without dispatch", async () => {
  const { runtime, keepAwake, broadcast, call } = fixture();
  const other = fixture();
  const taskId = "cancel-before-acquire";
  db.createTask({ id: taskId, prompt: "queued", workspacePath: home, status: "queued" });
  const semaphore = runtime.state.taskSemaphore;
  semaphore.setLimit(1);
  await semaphore.acquire();
  const run = vi.spyOn(runtime.preparation, "run").mockResolvedValue("completed");
  const pump = vi.spyOn(runtime.queue, "pumpQueue").mockImplementation(() => {});
  expect(runtime.lifecycle.launchTask(taskId, "queued", home)).toBe("queued");
  expect(other.runtime.state.busy).toBe(false);
  const decision = runtime.approvals.requestApproval({
    taskId, approvalId: "queued-plan", actionType: "plan.review", riskLevel: "high",
    summary: "review", payload: { round: 1, plan: { goalSummary: "test", nodes: [] } }
  });
  expect(other.runtime.approvals.resolveApproval("queued-plan", true)).toBe(false);
  expect(await call("task.cancel", { taskId })).toMatchObject({ cancelled: true });
  await expect(decision).resolves.toMatchObject({ approved: false });
  expect(await call("task.cancel", { taskId })).toMatchObject({ cancelled: false });
  semaphore.release();
  await Promise.resolve();
  expect(runtime.state.busy).toBe(false);
  expect(semaphore.available).toBe(1);
  expect(run).not.toHaveBeenCalled();
  expect(pump).toHaveBeenCalledTimes(1);
  expect(keepAwake.acquire).toHaveBeenCalledTimes(1);
  expect(keepAwake.release).toHaveBeenCalledTimes(1);
  expect(db.getTask(taskId)?.status).toBe("cancelled");
  expect(broadcast.mock.calls.filter(([event]) => event.type === "task.finished")).toHaveLength(1);
});

it.each(["resume", "cancel", "cancel-in-queue"])("yields the task slot and sleep inhibitor at a workflow stop (%s)", async action => {
  const { runtime, keepAwake, call } = fixture();
  const { namedAgentOwner } = await import("../named-agent-runtime.js");
  const taskId = "workflow-park-" + action;
  const owner = namedAgentOwner();
  db.createTask({ id: taskId, prompt: "local", workspacePath: home, status: "queued",
    execution: { prompt: "local", attachmentIds: [], desktopOwner: owner, autoWorkflow: true } });
  const semaphore = runtime.state.taskSemaphore;
  semaphore.setLimit(1);
  vi.spyOn(runtime.queue, "pumpQueue").mockImplementation(() => {});
  let resume!: () => void;
  vi.spyOn(runtime.preparation, "run").mockImplementation(async ({ entry }) => {
    await entry.workflowIdle!(() => new Promise<void>(resolve => { resume = resolve; }));
    return "completed";
  });
  runtime.lifecycle.launchTask(taskId, "local", home, undefined, undefined, 1, [], [], { workspaceOwner: owner });
  await vi.waitFor(() => expect(resume).toBeTypeOf("function"));
  expect(semaphore.available).toBe(1);
  expect(keepAwake.release).toHaveBeenCalledTimes(1);
  if (action === "cancel-in-queue") {
    await semaphore.acquire();
    resume();
    await vi.waitFor(() => expect(semaphore.queueLength).toBe(1));
  }
  if (action !== "resume") expect(await call("task.cancel", { taskId })).toMatchObject({ cancelled: true });
  resume();
  await vi.waitFor(() => expect(runtime.state.activeTasks.has(taskId)).toBe(false));
  expect(semaphore.queueLength).toBe(0);
  if (action === "cancel-in-queue") semaphore.release();
  expect(semaphore.available).toBe(1);
  expect(keepAwake.acquire).toHaveBeenCalledTimes(action === "resume" ? 2 : 1);
  expect(keepAwake.release).toHaveBeenCalledTimes(action === "resume" ? 2 : 1);
  expect(db.getTask(taskId)?.status).toBe(action === "resume" ? "completed" : "cancelled");
});

it("keeps desktop-only approval and delegation checks on the authenticated connection", async () => {
  const { runtime, call } = fixture();
  const taskId = "desktop-only";
  db.createTask({ id: taskId, prompt: "review", workspacePath: home, status: "running" });
  const decision = runtime.approvals.requestApproval({
    taskId, approvalId: "desktop-confirm", actionType: "terminal.complete", riskLevel: "high",
    desktopOnly: true, requireHuman: true, summary: "review", payload: {}
  });
  expect(await call("approval.list", { stdio: true, remote: false })).toEqual([]);
  await expect(call("approval.resolve", { approvalId: "desktop-confirm", approved: true, stdio: true }))
    .rejects.toThrow(/本机桌面端/);
  await expect(call("task.delegation.read", { taskId, stdio: true })).rejects.toThrow(/本机桌面端/);
  runtime.approvals.invalidateTask(taskId, "worker-interrupt");
  await expect(decision).resolves.toMatchObject({ approved: false });
});

it("keeps computer input in the pending desktop review, outside replay and cloud approval records", async () => {
  const { runtime, call, broadcast } = fixture();
  const taskId = "desktop-input";
  db.createTask({ id: taskId, prompt: "review", workspacePath: home, status: "running" });
  const payload = { text: "sensitive text", frontApp: "example", reason: "sensitive reason", source: "agent" };
  const decision = runtime.approvals.requestApproval({
    taskId, approvalId: "typing", actionType: "computer.type", riskLevel: "high",
    desktopOnly: true, requireHuman: true, summary: "type", payload
  });
  expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ payload }), expect.any(Number));
  expect(JSON.stringify(db.getTaskEvents({ taskId }))).not.toContain("sensitive");
  expect(JSON.stringify(db.getApproval("typing"))).not.toContain("sensitive");
  expect(await call("approval.list")).toEqual([]);
  const reply = vi.fn();
  await runtime.routes.get("approval.list")!({ method: "approval.list", params: {}, stdio: true, remote: false,
    connection: {}, clientOwner: () => "desktop", reply, reviewBotResult: vi.fn() });
  expect(reply).toHaveBeenCalledWith([expect.objectContaining({ payload })]);
  runtime.approvals.invalidateTask(taskId, "stopped");
  await expect(decision).resolves.toMatchObject({ approved: false });
});

it("registers the queue's project and broadcasts project.added exactly once", async () => {
  const { call, broadcast } = fixture();
  const project = fs.mkdtempSync(path.join(home, "enqueue-project-"));
  const params = { prompt: "queued", workspace: project, isolation: "local", claimMode: "manual" };
  await call("task.enqueue", params);
  expect(db.listProjects().filter((p) => p.path === project)).toHaveLength(1);
  expect(broadcast.mock.calls.filter(([event]) => event.type === "project.added" && event.path === project))
    .toHaveLength(1);
  await call("task.enqueue", params);
  expect(db.listProjects().filter((p) => p.path === project)).toHaveLength(1);
  expect(broadcast.mock.calls.filter(([event]) => event.type === "project.added" && event.path === project))
    .toHaveLength(1);
});
