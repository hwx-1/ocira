import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-run-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "run.db");
let db: typeof import("../db/sqlite.js").daemonDb;
let proto: Record<string, (...args: any[]) => any>;
beforeAll(async () => {
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  const { RunScheduler } = await import("../transport/tasks/run-scheduler.js");
  proto = RunScheduler.prototype as unknown as typeof proto;
}, 60_000);
afterAll(() => {
  db?.db.close();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("durable Run execution", () => {
  it("propagates a dispatch failure through all descendants in one pump", async () => {
    const runId = "dispatch-failure";
    db.createRun({ id: runId, objective: "test" });
    db.createRunTask({ id: "top", runId, spec: "top" });
    db.createRunTask({ id: "middle", runId, spec: "middle", deps: ["top"] });
    db.createRunTask({ id: "last", runId, spec: "last", deps: ["middle"] });
    const dispatchRunTask = vi.fn((_run, row) => db.updateRunTask(row.id, { status: "failed" }));
    const hub = { runPumping: new Set(), dispatchRunTask, emitRunTaskUpdate: vi.fn(), host: { emit: vi.fn() } };
    await proto.pumpRun.call(hub, runId);
    expect(dispatchRunTask).toHaveBeenCalledTimes(1);
    expect(db.getRunTask("last")).toMatchObject({ status: "blocked", note: expect.stringContaining("middle") });
    expect(db.getRun(runId)?.status).toBe("failed");

    db.updateRunTask("top", { status: "completed" });
    db.setRunStatus(runId, "active");
    dispatchRunTask.mockImplementation((_run, row) => db.updateRunTask(row.id, { status: "completed" }));
    await proto.pumpRun.call(hub, runId);
    expect(dispatchRunTask.mock.calls.slice(1).map(([, row]) => row.id)).toEqual(["middle", "last"]);
    expect(db.getRun(runId)?.status).toBe("completed");
  });

  it("does not rerun interrupted workers, settle a superseded worker, or lose a committed result", () => {
    const runId = "recover";
    db.createRun({ id: runId, objective: "test" });
    for (const [id, status] of [["old", "interrupted"], ["queue", "queued"], ["done", "completed"]] as const) {
      db.createRunTask({ id, runId, spec: id });
      db.createTask({ id: "task-" + id, prompt: id, workspacePath: home });
      db.updateTaskStatus("task-" + id, status);
      db.updateRunTask(id, { status: "dispatched", workerId: "worker-" + id, taskId: "task-" + id });
    }
    db.upsertDagNode({ id: "node-done", taskId: "task-done", expertId: "test", status: "completed", outputPayload: "resolved output" });
    const hub = { pumpRun: vi.fn(), emitRunTaskUpdate: vi.fn() };
    proto.settleRunTask.call(hub, { id: "wrong-worker", run_task_id: "queue", task_id: "task-queue" }, "completed");
    expect(db.getRunTask("queue")?.status).toBe("dispatched");
    proto.recoverRunDependencies.call(hub);
    expect(db.getRunTask("old")).toMatchObject({ status: "failed", attempts: 0, note: expect.stringContaining("未自动重跑") });
    expect(db.getRunTask("queue")?.status).toBe("dispatched");
    expect(db.getRunTask("done")).toMatchObject({ status: "completed", result: "resolved output" });

    proto.settleRunTask.call(hub, { id: "worker-queue", run_task_id: "queue", task_id: "task-queue" }, "failed");
    expect(db.getRunTask("queue")).toMatchObject({ status: "failed", attempts: 1, note: expect.stringContaining("未自动重跑") });
  });
});
