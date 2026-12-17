import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-bot-review-"));
const emit = vi.fn();
const dispatch = vi.fn(() => ({ workerId: null, taskId: "unexpected", status: "running" }));
let reminders: typeof import("./bot-reminders.js");
let remote: typeof import("./remote.js").remoteManager;
let push: typeof import("./push.js").pushManager;
let settings: typeof import("./settings.js").engineSettings;
let db: typeof import("../db/sqlite.js").daemonDb;
let attempts: typeof import("./task-settlement.js");
let bots: typeof import("./bot-runtime.js");
let runtime: import("./bot-runtime.js").BotRuntime;
beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "test.sqlite"));
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  attempts = await import("./task-settlement.js");
  bots = await import("./bot-runtime.js");
  reminders = await import("./bot-reminders.js");
  ({ remoteManager: remote } = await import("./remote.js"));
  ({ pushManager: push } = await import("./push.js"));
  ({ engineSettings: settings } = await import("./settings.js"));
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("no network calls allowed"); }));
  runtime = new bots.BotRuntime({ dispatch, cancelTask: vi.fn(), emit });
  db.createBot({ id: "owner", name: "QA", avatar: "Q", expertId: "expert", persona: "",
    preferredModelId: null, directory: path.join(home, "bots", "qa"), projectPath: home });
}, 30_000);
afterAll(() => {
  runtime?.stop();
  db?.db.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(home, { recursive: true, force: true });
});

function start(id: string) {
  db.createBotAutomation({ id, botId: "owner", name: id, prompt: "常规检查", enabled: true, triggerType: "manual",
    projectPath: home, isolation: "local", schedule: null, timezone: "UTC", nextRunAt: null,
    webhookToken: null, webhookSigningKey: null, webhookFilter: {}, requireSignature: true });
  db.createTask({ id, botId: "owner", prompt: "检查", workspacePath: home, isolation: "local", status: "running",
    execution: { prompt: "检查", attachmentIds: [] } });
  db.createBotRun({ id, automationId: id, botId: "owner", prompt: "检查", projectPath: home, triggerType: "manual" });
  db.updateBotRun(id, { taskId: id, status: "running" });
  return attempts.beginAttempt(id, 1);
}
const view = (id: string) => bots.runView(db.getBotRun(id)!);
function finish(id: string, attemptId: string, content = "本轮结论") {
  return attempts.settleAttempt(db.getTask(id)!, { status: "completed", attemptId, transcript: { content },
    checks: [{ key: "unit", runner: "test", status: "passed", exitCode: 0 }] });
}

function rows(id: string) {
  return db.db.prepare("SELECT * FROM bot_reminders WHERE run_id=? ORDER BY id").all(id) as Array<{
    state: string; source_seq: number; tries: number; created_at: number; kind: string; channel: string
  }>;
}
function token(now?: number) {
  const claim = reminders.claimDesktopReminder(now);
  if (!("token" in claim) || !claim.token) throw new Error("no claim");
  return claim.token;
}

afterEach(() => {
  vi.restoreAllMocks();
  expect(fetch).not.toHaveBeenCalled();
  reminders.cancelDisabledReminders(false, false, false, false);
});

describe("Bot reminder outbox", () => {
  it("rolls back the result, event and in-app receipt when recording the reminder fails; recovers one item", () => {
    const id = "crash";
    const attempt = start(id);
    db.db.exec("CREATE TEMP TRIGGER abort_record BEFORE INSERT ON bot_reminders BEGIN SELECT RAISE(ABORT,'simulated crash'); END");
    try { expect(() => finish(id, attempt)).toThrow("simulated crash"); }
    finally { db.db.exec("DROP TRIGGER abort_record"); }
    expect(view(id).status).toBe("running");
    expect(db.getTaskEvents({ taskId: id })).toHaveLength(0);
    expect(rows(id)).toEqual([]);
    expect(db.db.prepare("SELECT 1 FROM bot_run_receipts WHERE run_id=?").get(id)).toBeUndefined();
    const recover = attempts.prepareRecovery(db.getTask(id)!, attempt)!;
    expect(recover()?.status).toBe("completed");
    expect(recover()).toBeUndefined();
    const [event] = db.getTaskEvents({ taskId: id });
    expect(event.event).toMatchObject({ type: "task.finished", botReminder: true });
    reminders.recordBotReminder(id, id, event.seq);
    expect(rows(id)).toMatchObject([{ kind: "review", tries: 0, state: "pending", source_seq: event.seq }]);
    expect(view(id).review?.state).toBe("pending");
  });

  it("keeps one undelivered claim through restart, then never resends an unacknowledged OS submission", () => {
    const id = "unknown";
    finish(id, start(id));
    reminders.recoverBotReminders(Date.now(), true);
    const idempotency = token();
    expect(reminders.claimDesktopReminder()).toEqual({ retryAfterMs: null });
    expect(reminders.confirmDesktopReminder(idempotency, false)).toBe(true);
    expect(reminders.confirmDesktopReminder(idempotency, false)).toBe(false);
    reminders.recoverBotReminders(Date.now(), true);
    expect(reminders.finishBotReminder(idempotency, "submitted")).toBe(false);
    expect(reminders.claimDesktopReminder()).toEqual({ retryAfterMs: null });
    expect(view(id)).toMatchObject({ reminderIssue: "unknown", review: { state: "pending" } });
    expect(rows(id)).toMatchObject([{ state: "unknown", tries: 1 }]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("retries only known preflight failures, after 30s then 120s, on the same key", () => {
    const id = "retry";
    finish(id, start(id));
    const now = Date.now();
    const first = token(now);
    expect(reminders.finishBotReminder(first, "transient", now)).toBe(true);
    expect(reminders.finishBotReminder(first, "transient", now)).toBe(false);
    expect(reminders.claimDesktopReminder(now + 29_999)).toEqual({ retryAfterMs: 1 });
    const second = token(now + 30_000);
    expect(second).not.toBe(first);
    reminders.finishBotReminder(second, "transient", now + 30_000);
    expect(reminders.claimDesktopReminder(now + 149_999)).toEqual({ retryAfterMs: 1 });
    reminders.finishBotReminder(token(now + 150_000), "transient", now + 150_000);
    expect(reminders.claimDesktopReminder(now + 300_000)).toEqual({ retryAfterMs: null });
    expect(rows(id)).toMatchObject([{ state: "exhausted", tries: 3 }]);
    expect(view(id)).toMatchObject({ reminderIssue: "exhausted", review: { state: "pending" } });
  });

  it("does not revive muted, expired, focused, disabled or decided items", () => {
    const prefs = settings.get();
    const disabled = vi.spyOn(settings, "get").mockReturnValue({
      ...prefs, notifications: { ...prefs.notifications, onTaskComplete: false }
    });
    finish("muted", start("muted"));
    disabled.mockRestore();
    expect(rows("muted")).toMatchObject([{ state: "cancelled" }]);
    expect(view("muted").review?.state).toBe("pending");
    finish("expired", start("expired"));
    expect(reminders.claimDesktopReminder(Date.now() + 900_000)).toEqual({ retryAfterMs: null });
    finish("focused", start("focused"));
    expect(reminders.confirmDesktopReminder(token(), true)).toBe(false);
    const decided = start("decided");
    finish("decided", decided);
    const claim = token();
    runtime.review("decided", decided, "accepted");
    expect(reminders.confirmDesktopReminder(claim, false)).toBe(false);
    finish("disabled", start("disabled"));
    const stale = token();
    reminders.cancelDisabledReminders(true, false, true, true);
    expect(reminders.confirmDesktopReminder(stale, false)).toBe(false);
    finish("stopped", start("stopped"));
    db.updateBotAutomation("stopped", { enabled: false });
    db.updateBotAutomation("stopped", { enabled: true });
    finish("paused", start("paused"));
    db.updateBot("owner", { enabled: false });
    db.updateBot("owner", { enabled: true });
    expect(reminders.claimDesktopReminder()).toEqual({ retryAfterMs: null });
    for (const id of ["muted", "expired", "focused", "decided", "disabled", "stopped", "paused"]) {
      expect(rows(id)).toMatchObject([{ state: "cancelled" }]);
    }
  });

  it("stops on owner changes, superseded PRs and non-actionable cancellations", async () => {
    finish("changed", start("changed"));
    const { cloudSession } = await import("./cloud-session.js");
    const owner = vi.spyOn(cloudSession, "status").mockReturnValue({ linked: true, userId: "other", cloudUrl: "https://invalid.test" });
    expect(reminders.claimDesktopReminder()).toEqual({ retryAfterMs: null });
    owner.mockRestore();
    finish("moved", start("moved"));
    db.db.prepare("INSERT INTO github_check_sources (run_id, automation_id, source, superseded) VALUES ('moved','moved','{}',1)").run();
    const cancelled = start("cancelled");
    attempts.settleAttempt(db.getTask("cancelled")!, { status: "cancelled", attemptId: cancelled });
    expect(reminders.claimDesktopReminder()).toEqual({ retryAfterMs: null });
    expect(rows("changed")[0].state).toBe("cancelled");
    expect(rows("moved")[0].state).toBe("cancelled");
    expect(rows("cancelled")).toHaveLength(0);
  });

  it("keeps questions and faults distinct without persisting their private text", () => {
    const question = start("ask");
    attempts.settleAttempt(db.getTask("ask")!, { status: "waiting_input", attemptId: question,
      input: { requestId: "e6b7a21e-8c22-49e9-a572-fcf302ca63ce", round: 1,
        sections: [{ nodeId: "q", questions: [{ question: "private question" }] }] } });
    expect(reminders.claimDesktopReminder()).toMatchObject({ kind: "input" });
    const failure = start("failure");
    attempts.settleAttempt(db.getTask("failure")!, { status: "failed", error: "private fault", attemptId: failure });
    expect(reminders.claimDesktopReminder()).toMatchObject({ kind: "failure" });
    start("stranded");
    attempts.prepareRecovery(db.getTask("stranded")!)!();
    expect(reminders.claimDesktopReminder()).toMatchObject({ kind: "interrupted" });
    expect(JSON.stringify([...rows("ask"), ...rows("failure")])).not.toContain("private");
  });

  it("never retargets a previously eligible phone after revocation or rotation, and unknown outcomes are not retried", async () => {
    const target = vi.spyOn(remote, "botPushTargets").mockReturnValue(new Map([["phone:before", "paired"]]));
    const submit = vi.spyOn(push, "submit").mockResolvedValue("unknown");
    finish("rotate", start("rotate"));
    target.mockReturnValue(new Map([["phone:after", "paired"]]));
    await reminders.dispatchBotPushes();
    expect(submit).not.toHaveBeenCalled();
    expect(rows("rotate")[1].state).toBe("cancelled");
    finish("loss", start("loss"), "private command");
    await Promise.all([reminders.dispatchBotPushes(), reminders.dispatchBotPushes()]);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith("paired", {
      title: "Bot 结果待验收", body: "请打开 Ocira 查看任务", data: { type: "task.finished", taskId: "loss" }
    });
    expect(rows("loss")[1]).toMatchObject({ state: "unknown", tries: 1 });
    await reminders.dispatchBotPushes();
    expect(submit).toHaveBeenCalledTimes(1);
  });
});
