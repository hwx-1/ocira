import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WebSocket } from "ws";
import { EventEmitter } from "node:events";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { TaskBotReview, TaskListSyncResult, TaskSummary } from "@myagent/protocol-sdk";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-paired-review-"));
const project = path.join(home, "project");
const other = path.join(home, "other");
const pair = "paired";
const account = { linked: true, email: "test@example.invalid" };
const emit = vi.fn();
const dispatch = vi.fn(() => { throw new Error("review must not dispatch"); });
const phone = new EventEmitter();
const link = { protocol: 2, peerOnline: true, attached: true, client: phone, session: { isReady: true } };
const settings = { enabled: true, allowApprovals: false, allowDispatch: false, allowBotReview: true, allowedProjects: [project] };
const recheck = vi.fn(async () => {});
vi.mock("../system/github-check.js", async importOriginal => ({
  ...await importOriginal<typeof import("../system/github-check.js")>(),
  validateCheckTask: recheck
}));

let db: typeof import("../db/sqlite.js").daemonDb;
let settlement: typeof import("../system/task-settlement.js");
let runtime: import("../system/bot-runtime.js").BotRuntime;
let scope: (method: string, params: Record<string, unknown>) => string | null;
const reviewMethod = "task.reviewBotResult";
let seq = 0;

function rpc<T>(method: string, params: Record<string, unknown> = {}) {
  return new Promise<T>((resolve, reject) => {
    const denial = scope(method, params);
    if (denial) { reject(new Error(denial)); return; }
    const id = ++seq;
    phone.once("reply:" + id, response => response.error ? reject(new Error(response.error.message)) : resolve(response.result));
    phone.emit("message", JSON.stringify({ jsonrpc: "2.0", method, id, params }));
  });
}

beforeAll(async () => {
  fs.mkdirSync(project);
  fs.mkdirSync(other);
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "isolated.sqlite"));
  const { cloudSession } = await import("../system/cloud-session.js");
  vi.spyOn(cloudSession, "status").mockImplementation(() => account as ReturnType<typeof cloudSession.status>);
  const { engineSettings } = await import("../system/settings.js");
  const defaults = engineSettings.get();
  vi.spyOn(engineSettings, "get").mockImplementation(() => ({ ...defaults, remote: { ...defaults.remote, ...settings } }));
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  settlement = await import("../system/task-settlement.js");
  const { DaemonControlHub } = await import("./ws-server.js");
  const { BotRuntime } = await import("../system/bot-runtime.js");
  const { DaemonRuntime } = await import("./runtime/daemon-runtime.js");
  const { remoteManager } = await import("../system/remote.js");
  const host = remoteManager as unknown as {
    store: { pairings: Record<string, unknown>; account: string };
    links: Map<string, typeof link>;
    checkScope: typeof scope;
  };
  host.store.account = account.email;
  host.store.pairings[pair] = { v: 2, revoked: false };
  host.links.set(pair, link);
  scope = host.checkScope.bind(host);
  runtime = new BotRuntime({ emit, dispatch, cancelTask: vi.fn() });
  // Stand in for a paired transport, using the real RPC router, permission checks and SQLite.
  const start = vi.spyOn(DaemonRuntime.prototype, "start").mockImplementationOnce(function (this: InstanceType<typeof DaemonRuntime>) {
    this.botRuns.botRuntime = runtime;
    this.events.scheduleRowsChanged = vi.fn();
  });
  const ready = vi.spyOn(DaemonRuntime.prototype, "onReady").mockImplementationOnce(() => {});
  let hub: InstanceType<typeof DaemonControlHub>;
  try {
    hub = new DaemonControlHub("stdio");
    await hub.ready;
  } finally {
    start.mockRestore();
    ready.mockRestore();
  }
  Object.assign(phone, { send(raw: string) {
    const response = JSON.parse(raw);
    phone.emit("reply:" + response.id, response);
  } });
  hub.attachClient(phone as unknown as WebSocket, { pairingId: pair, trusted: true });
  db.createBot({ id: "owner", name: "QA", avatar: "Q", expertId: "expert", persona: "",
    preferredModelId: null, directory: path.join(home, "bots", "qa"), projectPath: project });
}, 30_000);

beforeEach(() => {
  settings.allowBotReview = true;
  link.client = phone;
  link.protocol = 2;
  link.peerOnline = true;
  link.session.isReady = true;
  account.email = "test@example.invalid";
  emit.mockClear();
  recheck.mockClear();
});

afterAll(() => {
  runtime?.stop();
  db?.db.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function complete(taskId: string, workspacePath = project, extraRoots: string[] = []) {
  const runId = "run-" + taskId;
  db.createTask({ id: taskId, workspacePath, extraRoots, botId: "owner", prompt: "检查", isolation: "local",
    status: "running", execution: { prompt: "检查", attachmentIds: [] } });
  db.createBotRun({ id: runId, automationId: "automation", botId: "owner", prompt: "private instruction",
    projectPath: workspacePath, triggerType: "manual" });
  db.updateBotRun(runId, { taskId, status: "running" });
  const attemptId = settlement.beginAttempt(taskId, 1);
  settlement.settleAttempt(db.getTask(taskId)!, { status: "completed", attemptId,
    transcript: { content: "private result" }, checks: [{ key: "unit", runner: "test", status: "passed", exitCode: 0 }] });
  return { taskId, attemptId, decision: "accepted" };
}
async function receipt(id: string, includeBotReview = true) {
  const rows = await rpc<TaskSummary[]>("task.list", { includeBotReview });
  return rows.find(row => row.id === id)?.botReview;
}

it("only returns a minimal current receipt to an opted-in client, including read-only mode", async () => {
  const input = complete("read");
  expect(await receipt(input.taskId, false)).toBeUndefined();
  settings.allowBotReview = false;
  const row = await receipt(input.taskId);
  expect(row).toEqual({ taskId: input.taskId, attemptId: input.attemptId, round: 1, state: "pending", botName: "QA",
    delivery: "workspace", passedChecks: 1, totalChecks: 1, canReview: false, canFollowUp: false });
  await expect(rpc(reviewMethod, input)).rejects.toThrow(/验收/);
  for (const method of ["bot.run.review", "bot.run.list", "bot.run.get", "bot.run.retry",
    "bot.reminder.claim", "bot.reminder.confirm", "bot.reminder.finish"]) {
    expect(scope(method, input)).toMatch(/未开放/);
  }
});

it("accepts one exact attempt, sends a delta and leaves approvals, execution and unrelated tasks unchanged", async () => {
  const input = complete("accept");
  const otherInput = complete("unrelated");
  const args = { includeBotReview: true, acceptRowDelta: true };
  const first = await rpc<TaskListSyncResult>("task.list", args);
  expect(first.rows?.find(t => t.id === input.taskId)?.botReview?.canReview).toBe(true);
  await expect(rpc(reviewMethod, { ...input, attemptId: otherInput.attemptId })).rejects.toThrow();
  await expect(rpc(reviewMethod, { ...input, runId: "run-unrelated" })).rejects.toThrow();
  const accepted = await rpc<TaskBotReview>(reviewMethod, input);
  expect(accepted).toMatchObject({ taskId: input.taskId, attemptId: input.attemptId, state: "accepted", decidedAt: expect.any(Number) });
  expect(await rpc(reviewMethod, input)).toEqual(accepted);
  await expect(rpc(reviewMethod, { ...input, decision: "returned" })).rejects.toThrow();
  expect(emit).toHaveBeenCalledTimes(1);
  const diff = await rpc<TaskListSyncResult>("task.list", { ...args, afterSnapshotId: first.snapshotId });
  expect(diff.delta?.upserts.map(row => row.id)).toEqual([input.taskId]);
  expect(diff.delta?.upserts[0].botReview).toEqual(accepted);
  expect((await receipt(otherInput.taskId))?.state).toBe("pending");
  expect(db.listPendingApprovals()).toHaveLength(0);
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps return separate from a new instruction and loses access after archiving", async () => {
  const input = complete("return");
  expect(await rpc(reviewMethod, { ...input, decision: "returned" })).toMatchObject({ state: "returned", canFollowUp: false });
  expect(db.getTask(input.taskId)).toMatchObject({ round: 1, status: "completed" });
  expect(scope("task.followUp", input)).toMatch(/下发/);
  db.setTaskArchived(input.taskId, true);
  await expect(rpc(reviewMethod, input)).rejects.toThrow();
  const rows = await rpc<TaskSummary[]>("task.list", { includeBotReview: true, archived: true });
  expect(rows.find(t => t.id === input.taskId)?.botReview).toBeUndefined();
});

it("does not expose or accept receipts outside either project root or through a stale pairing", async () => {
  const outside = complete("outside", other);
  const extra = complete("extra", project, [other]);
  for (const input of [outside, extra]) {
    expect(await receipt(input.taskId)).toBeUndefined();
    await expect(rpc(reviewMethod, input)).rejects.toThrow(/范围/);
  }
  const input = complete("stale-pair");
  for (const update of [{ protocol: 1 }, { protocol: 2, peerOnline: false }, { peerOnline: true, client: new EventEmitter() }]) {
    Object.assign(link, update);
    expect(await receipt(input.taskId)).toBeUndefined();
    await expect(rpc(reviewMethod, input)).rejects.toThrow();
  }
  link.client = phone;
  account.email = "changed@example.invalid";
  await expect(rpc(reviewMethod, input)).rejects.toThrow();
  expect(emit).not.toHaveBeenCalled();
});

it("checks pairing and toggles again after async PR validation before recording the decision", async () => {
  const input = complete("revoked");
  db.db.prepare("INSERT INTO github_check_sources(run_id, automation_id, task_id, source) VALUES (?, ?, ?, ?)").run(
    "run-revoked", "automation", input.taskId, JSON.stringify({ repository: "demo/test", pullNumber: 2, headSha: "b".repeat(40) }));
  recheck.mockImplementationOnce(async () => { settings.allowBotReview = false; });
  await expect(rpc(reviewMethod, input)).rejects.toThrow(/验收/);
  expect(recheck).toHaveBeenCalledOnce();
  settings.allowBotReview = true;
  recheck.mockImplementationOnce(async () => { link.session.isReady = false; });
  await expect(rpc(reviewMethod, input)).rejects.toThrow();
  link.session.isReady = true;
  expect((await receipt(input.taskId))?.state).toBe("pending");
  expect(emit).not.toHaveBeenCalled();
});

it("keeps older unresolved results visible without displacing recent tasks or leaking out-of-scope rows", async () => {
  const pending = complete("older");
  complete("other-project", other);
  for (let i = 0; i < 54; i++) {
    db.createTask({ id: "newer-" + i, workspacePath: project, status: "running", prompt: "recent" });
  }
  db.db.prepare("UPDATE tasks SET updated_at=1, created_at=1 WHERE bot_id IS NOT NULL").run();
  const recent = await rpc<TaskSummary[]>("task.list", { limit: 50 });
  expect(recent).toHaveLength(50);
  expect(recent.every(t => t.id.startsWith("newer-"))).toBe(true);
  const args = { limit: 50, includeBotReview: true, reviewLimit: 30 };
  const rows = await rpc<TaskSummary[]>("task.list", args);
  expect(rows.filter(t => t.id === pending.taskId).map(t => t.botReview?.state)).toEqual(["pending"]);
  expect(rows.some(t => t.id === "other-project")).toBe(false);
  expect(rows.filter(t => t.id.startsWith("newer-"))).toHaveLength(50);
  const before = db.getTask(pending.taskId)!;
  await rpc(reviewMethod, { ...pending, decision: "returned" });
  const limited = await rpc<TaskSummary[]>("task.list", { ...args, reviewLimit: 1 });
  expect(limited.find(t => t.id === pending.taskId)?.botReview?.state).toBe("returned");
  expect(limited.length).toBeLessThanOrEqual(51);
  expect(db.getTask(pending.taskId)?.lastConversationAt).toBe(before.lastConversationAt);
  link.protocol = 1;
  expect(await rpc("task.list", args)).toEqual(await rpc("task.list", { limit: 50 }));
});

it("competing desktop and phone decisions cannot both win while the phone is revalidating", async () => {
  const input = complete("concurrent");
  db.db.prepare("INSERT INTO github_check_sources(run_id, automation_id, task_id, source) VALUES (?, ?, ?, ?)").run(
    "run-concurrent", "automation", input.taskId, JSON.stringify({ repository: "demo/test", pullNumber: 2, headSha: "c".repeat(40) }));
  recheck.mockImplementationOnce(async () => {
    expect(runtime.review("run-concurrent", input.attemptId, "returned").review?.state).toBe("returned");
  });
  await expect(rpc(reviewMethod, input)).rejects.toThrow();
  const fresh = await receipt(input.taskId);
  expect(fresh?.state).toBe("returned");
  expect(await rpc(reviewMethod, { ...input, decision: "returned" })).toEqual(fresh);
  expect(db.db.prepare("SELECT decision FROM bot_run_receipts WHERE run_id='run-concurrent'").all()).toEqual([{ decision: "returned" }]);
  expect(emit).toHaveBeenCalledOnce();
  expect(dispatch).not.toHaveBeenCalled();
});
