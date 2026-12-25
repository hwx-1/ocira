import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-bot-binding-"));
let db: typeof import("../db/sqlite.js").daemonDb;
let createTestRuntime: typeof import("../testing/daemon-runtime.js").createTestRuntime;
beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", root);
  vi.stubEnv("DAEMON_DB_PATH", path.join(root, "isolated.db"));
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  ({ createTestRuntime } = await import("../testing/daemon-runtime.js"));
  db.createBot({ id: "owner", name: "QA", avatar: "Q", expertId: "test", persona: "",
    preferredModelId: null, directory: path.join(root, "bots", "qa"), projectPath: root });
}, 30_000);

afterAll(() => {
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function fixture(id: string) {
  db.createBotAutomation({ id, botId: "owner", name: id, prompt: "check", enabled: true, triggerType: "manual",
    projectPath: root, isolation: "local", schedule: null, timezone: "UTC", nextRunAt: null,
    webhookToken: null, webhookSigningKey: null, webhookFilter: {}, requireSignature: true });
  db.createBotRun({ id, botId: "owner", automationId: id, triggerType: "manual", projectPath: root, prompt: "check" });
  const launchTask = vi.fn((taskId: string) => {
    expect(db.db.inTransaction).toBe(false);
    expect(db.getBotRun(id)).toMatchObject({ task_id: taskId, worker_id: db.getTask(taskId)?.workerId });
    return "queued" as const;
  });
  const emit = vi.fn();
  const hub = createTestRuntime();
  hub.events.emit = emit;
  Object.assign(hub.workers, { workerView: vi.fn(), emitWorkerStatus: vi.fn() });
  hub.tasks.lifecycle.launchTask = launchTask;
  const once = () => hub.tasks.workers.createWorkerAndLaunch({
    botId: "owner", botRunId: id, projectPath: root, prompt: id, effectivePrompt: id, isolation: "local", desktopOwner: "desktop"
  });
  return { once, emit, launchTask };
}

it("atomically binds a queued task to its Bot cycle before dispatch and interrupts it on restart", () => {
  const { once, emit, launchTask } = fixture("bind");
  db.db.exec("CREATE TEMP TRIGGER abort_bind BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  try { expect(once).toThrow("test rollback"); } finally { db.db.exec("DROP TRIGGER abort_bind"); }
  expect(db.getBotRun("bind")?.task_id).toBeNull();
  expect(db.db.prepare("SELECT id FROM workers").all()).toEqual([]);
  expect(emit).not.toHaveBeenCalled();
  const { taskId } = once();
  expect(db.getTaskRound(taskId, 1)?.desktopOwner).toBeUndefined();
  expect(once).toThrow(/已关联/);
  expect(launchTask).toHaveBeenCalledTimes(1);
  db.interruptOrphanedBotRuns();
  expect(db.getTask(taskId)?.status).toBe("interrupted");
  expect(db.getBotRun("bind")?.status).toBe("interrupted");
  expect(once).toThrow(/已关联/);
});

it("binds desktop provenance to each queued instruction and never upgrades duplicate or automatic work", () => {
  const workerId = "worker_identity";
  const enqueue = (requestId: string, source: "user" | "coordinator" | "run", desktopOwner?: string) =>
    db.enqueueWorkerInstruction(workerId, { requestId, prompt: "check", source, desktopOwner }).instruction;
  expect(enqueue("remote", "user").desktop_owner).toBeNull();
  expect(enqueue("remote", "user", "desktop").desktop_owner).toBeNull();
  expect(enqueue("automatic", "coordinator", "desktop").desktop_owner).toBeNull();
  expect(enqueue("workflow", "run", "desktop").desktop_owner).toBeNull();
  const local = enqueue("local", "user", "desktop");
  expect(db.getWorkerInstruction(local.id)?.desktop_owner).toBe("desktop");
});

it.each([
  ["desktop", "desktop", true],
  [undefined, "desktop", false],
  ["desktop", undefined, false],
  ["old-account", "desktop", false],
  [undefined, undefined, false]
] as const)("checks Bot dispatch owner %s against round owner %s before local workspace access", (workspaceOwner, desktopOwner, expected) => {
  const id = `bot_${workspaceOwner}_${desktopOwner}`;
  db.createTask({ id, botId: "owner", prompt: "fixture", workspacePath: root,
    execution: { desktopOwner, prompt: "fixture", attachmentIds: [] } });
  // Exercise the real launch and provenance check without ever starting the model.
  const hub = createTestRuntime();
  hub.terminal.keepAwake.acquire = vi.fn();
  hub.tasks.state.taskSemaphore.acquire = () => new Promise(() => {});
  hub.tasks.lifecycle.launchTask(id, "fixture", root, undefined, undefined, 1, [], [], { workspaceOwner });
  const signal = hub.tasks.state.activeTasks.get(id)!.controller.signal;
  expect(hub.tasks.approvals.isTrustedLocalWorkspaceAttempt(db.getTask(id), signal)).toBe(expected);
  expect(hub.tasks.approvals.isDesktopAttempt(db.getTask(id), signal)).toBe(false);
});

it("stopping between registration and launch cannot leave dispatchable work", () => {
  const { once, launchTask } = fixture("stop");
  db.updateBotAutomation("stop", { enabled: false });
  expect(once).toThrow(/已停用/);
  expect(db.getBotRun("stop")?.task_id).toBeNull();
  expect(launchTask).not.toHaveBeenCalled();
});
