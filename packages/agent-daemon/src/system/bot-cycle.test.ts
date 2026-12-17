import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { scheduleKey } from "./bot-schedule.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-scheduled-cycle-"));
let db: typeof import("../db/sqlite.js").daemonDb;
let runtime: import("./bot-runtime.js").BotRuntime;
const dispatch = vi.fn(({ runId }: { runId: string }) => {
  const run = db.getBotRun(runId)!;
  return { workerId: null, taskId: "task-" + run.id, status: "accepted" };
});
beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "test.sqlite"));
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  const { BotRuntime } = await import("./bot-runtime.js");
  runtime = new BotRuntime({ dispatch, cancelTask: vi.fn(), emit: vi.fn() });
  db.createBot({ id: "owner", name: "QA", avatar: "Q", expertId: "expert", persona: "",
    preferredModelId: null, directory: path.join(home, "bots", "qa"), projectPath: home });
});
afterAll(() => {
  runtime?.stop();
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function setup(id: string, due: number) {
  db.createBotAutomation({ id, botId: "owner", name: id, prompt: "常规检查", enabled: true, triggerType: "schedule",
    projectPath: home, isolation: "local", schedule: "30 1 * * *", timezone: "America/New_York", nextRunAt: due,
    webhookToken: null, webhookSigningKey: null, webhookFilter: {}, requireSignature: true });
  return {
    rows: () => db.listBotRuns({ automationId: id }).runs,
    cursor: () => db.getBotAutomation(id)?.next_run_at,
    stop: () => db.updateBotAutomation(id, { enabled: false })
  };
}
describe("scheduled cycle registration", () => {
  it("rolls back cursor on insert failure, then dispatches after commit only once for each DST instant", async () => {
    const due = Date.parse("2026-11-01T05:30:00Z");
    const next = Date.parse("2026-11-01T06:30:00Z");
    const schedule = setup("cycle", due);
    const calls = dispatch.mock.calls.length;
    db.db.exec(`CREATE TEMP TRIGGER fail_cycle BEFORE INSERT ON bot_runs
      BEGIN SELECT RAISE(ABORT, 'simulated crash'); END`);
    try { await runtime.tick(due); } finally { db.db.exec("DROP TRIGGER fail_cycle"); }
    expect(schedule.cursor()).toBe(due);
    expect(schedule.rows()).toEqual([]);
    expect(dispatch).toHaveBeenCalledTimes(calls);
    const committed: boolean[] = [];
    dispatch.mockImplementationOnce(({ runId }) => {
      committed.push(!db.db.inTransaction && schedule.cursor() === next && db.getBotRun(runId)?.scheduled_key === scheduleKey(due));
      return { workerId: null, taskId: runId, status: "accepted" };
    });
    await runtime.tick(due + 15_000);
    await runtime.tick(due + 30_000);
    expect(committed).toEqual([true]);
    expect(schedule.rows()).toMatchObject([{ scheduled_timezone: "America/New_York", scheduled_at: due, status: "running" }]);
    db.updateBotRun(schedule.rows()[0].id, { status: "completed" });
    await runtime.tick(next);
    expect(dispatch).toHaveBeenCalledTimes(calls + 2);
    expect(new Set(schedule.rows().map(r => r.scheduled_key))).toEqual(new Set([scheduleKey(due), scheduleKey(next)]));
    schedule.stop();
  });

  it("a stale scheduler cannot move a suspended automation or overwrite a new cursor", async () => {
    const due = Date.parse("2026-12-01T06:30:00Z");
    const schedule = setup("conflict", due);
    const stale = db.getBotAutomation("conflict")!;
    schedule.stop();
    const read = vi.spyOn(db, "listDueBotAutomations").mockReturnValue([stale]);
    try {
      await runtime.tick(due);
      expect(schedule.cursor()).toBe(due);
      expect(db.getBotAutomation("conflict")?.enabled).toBe(0);
      db.updateBotAutomation("conflict", { enabled: true, nextRunAt: due + 120_000 });
      await runtime.tick(due);
      expect(schedule.cursor()).toBe(due + 120_000);
      expect(schedule.rows()).toEqual([]);
    } finally { read.mockRestore(); schedule.stop(); }
  });

  it("restart after registration never replays orphan work; even a recent missed tick gets exactly one skipped record", () => {
    const due = Date.now() - 5000;
    const schedule = setup("missed", due);
    const orphan = setup("orphan", due + 120_000);
    db.createBotRun({ id: "orphan", botId: "owner", automationId: "orphan", triggerType: "schedule",
      scheduledKey: scheduleKey(due), projectPath: home, prompt: "do not replay" });
    const calls = dispatch.mock.calls.length;
    runtime.start(); runtime.stop(); runtime.start(); runtime.stop();
    expect(orphan.rows()).toMatchObject([{ status: "interrupted" }]);
    expect(schedule.rows()).toMatchObject([{ status: "skipped", scheduled_at: due }]);
    expect(schedule.cursor()).toBeGreaterThan(due);
    expect(dispatch).toHaveBeenCalledTimes(calls);
    orphan.stop(); schedule.stop();
  });
});
