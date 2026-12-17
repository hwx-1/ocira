import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-bot-binding-"));
let db: typeof import("../db/sqlite.js").daemonDb;
let Hub: typeof import("./ws-server.js").DaemonControlHub;
beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", root);
  vi.stubEnv("DAEMON_DB_PATH", path.join(root, "isolated.db"));
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  ({ DaemonControlHub: Hub } = await import("./ws-server.js"));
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
    return "queued";
  });
  const emit = vi.fn();
  const hub = Object.assign(Object.create(Hub.prototype), {
    emit, workerView: vi.fn(), emitWorkerStatus: vi.fn(), workerCurrentInstruction: new Map(), launchTask
  });
  const once = () => hub.createWorkerAndLaunch({
    botId: "owner", botRunId: id, projectPath: root, prompt: id, effectivePrompt: id, isolation: "local"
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
  expect(once).toThrow(/已关联/);
  expect(launchTask).toHaveBeenCalledTimes(1);
  db.interruptOrphanedBotRuns();
  expect(db.getTask(taskId)?.status).toBe("interrupted");
  expect(db.getBotRun("bind")?.status).toBe("interrupted");
  expect(once).toThrow(/已关联/);
});

it("stopping between registration and launch cannot leave dispatchable work", () => {
  const { once, launchTask } = fixture("stop");
  db.updateBotAutomation("stop", { enabled: false });
  expect(once).toThrow(/已停用/);
  expect(db.getBotRun("stop")?.task_id).toBeNull();
  expect(launchTask).not.toHaveBeenCalled();
});
