import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-bot-review-"));
const emit = vi.fn();
const dispatch = vi.fn(() => ({ workerId: null, taskId: "unexpected", status: "running" }));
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
  runtime = new bots.BotRuntime({ dispatch, cancelTask: vi.fn(), emit });
  db.createBot({ id: "owner", name: "QA", avatar: "Q", expertId: "expert", persona: "",
    preferredModelId: null, directory: path.join(home, "bots", "qa"), projectPath: home });
}, 30_000);
afterAll(() => {
  runtime?.stop();
  db?.db.close();
  vi.unstubAllEnvs();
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

describe("Bot 交付验收", () => {
  it("只显示本轮结论，接受只记录当前交付，重放不再次通知或执行", () => {
    const id = "accept";
    const attemptId = start(id);
    db.upsertDagNode({ id: "old", taskId: id, expertId: "test", status: "completed", outputPayload: "上次的成功结果" });
    expect(view(id).checkpoint).toMatchObject({ attemptId, status: "running" });
    finish(id, attemptId);
    expect(view(id)).toMatchObject({ result: "本轮结论", status: "completed", review: { attemptId, state: "pending" },
      checkpoint: { attemptId, passedChecks: 1, totalChecks: 1 } });
    emit.mockClear();
    const reviewed = runtime.review(id, attemptId, "accepted");
    expect(reviewed.review).toMatchObject({ state: "accepted", decidedAt: expect.any(Number) });
    expect(runtime.review(id, attemptId, "accepted")).toEqual(reviewed);
    expect(() => runtime.review(id, attemptId, "returned")).toThrow();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.getTask(id)).toMatchObject({ status: "completed", round: 1 });
    expect(db.listPendingApprovals()).toHaveLength(0);
    db.queueTaskFollowUp(id, 1, { prompt: "独立追问", attachmentIds: [] });
    const other = attempts.beginAttempt(id, 2);
    finish(id, other, "新结果不能覆盖已经接受的回执");
    expect(view(id)).toMatchObject({ result: "本轮结论", review: { attemptId, state: "accepted" } });
  });

  it("退回只标记，收到追问才重新跟踪，过时页面不能验收第二轮", () => {
    const id = "return";
    const first = start(id);
    finish(id, first);
    expect(runtime.review(id, first, "returned").review?.state).toBe("returned");
    expect(db.getTask(id)?.status).toBe("completed");
    expect(dispatch).not.toHaveBeenCalled();
    db.queueTaskFollowUp(id, 1, { prompt: "补充验证", attachmentIds: [] });
    const second = attempts.beginAttempt(id, 2);
    expect(view(id)).toMatchObject({ status: "queued", result: null, checkpoint: { attemptId: second } });
    db.updateTaskStatus(id, "running");
    runtime.onTaskEvent(id, "task.started");
    expect(view(id).status).toBe("running");
    finish(id, second, "新的结论");
    expect(view(id)).toMatchObject({ status: "completed", result: "新的结论", review: { state: "pending", attemptId: second } });
    expect(() => runtime.review(id, first, "accepted")).toThrow();
    expect(runtime.review(id, second, "accepted").review?.state).toBe("accepted");
    expect(db.db.prepare("SELECT decision FROM bot_run_receipts WHERE run_id=? ORDER BY rowid").all(id))
      .toEqual([{ decision: "returned" }, { decision: "accepted" }]);
  });

  it("改写相同轮次、范围改变、无回执的历史均不能接受", () => {
    const id = "edit";
    const original = start(id);
    finish(id, original);
    expect(() => runtime.review(id, original, "approve")).toThrow();
    expect(() => runtime.review(id, "not-the-attempt", "accepted")).toThrow();
    db.rewindTask(id, 1, 0, { prompt: "replace", attachmentIds: [] });
    const next = attempts.beginAttempt(id, 1);
    finish(id, next);
    expect(view(id).review?.state).toBe("superseded");
    for (const key of [original, next]) expect(() => runtime.review(id, key, "accepted")).toThrow();
    const owner = start("scope");
    finish("scope", owner);
    db.db.prepare("UPDATE tasks SET bot_id='another' WHERE id='scope'").run();
    expect(() => runtime.review("scope", owner, "accepted")).toThrow();
    const legacy = start("legacy");
    db.updateBotRun("legacy", { status: "completed" });
    expect(view("legacy").review).toBeUndefined();
    expect(() => runtime.review("legacy", legacy, "accepted")).toThrow();
  });

  it("失败携带真实原因，旧节点正文不会当作本轮输出", () => {
    const id = "failure";
    const attemptId = start(id);
    attempts.settleAttempt(db.getTask(id)!, { status: "failed", error: "测试退出码 3", attemptId });
    expect(view(id)).toMatchObject({ status: "failed", result: null, error: "测试退出码 3" });
    expect(() => runtime.review(id, attemptId, "accepted")).toThrow();
    const absent = start("no-output");
    db.upsertDagNode({ id: "stale", taskId: "no-output", expertId: "test", status: "completed", outputPayload: "旧结果" });
    attempts.settleAttempt(db.getTask("no-output")!, { status: "completed", attemptId: absent });
    expect(view("no-output").result).toBeNull();
  });

  it("已手动释放的执行器不会因退回而重新启用", async () => {
    const { prepareReturn } = await import("./bot-review.js");
    const id = "manual-release";
    const attemptId = start(id);
    finish(id, attemptId);
    runtime.review(id, attemptId, "returned");
    db.createWorker({ id, taskId: id, botId: "owner", projectPath: home, agentKind: "builtin" });
    db.db.prepare("UPDATE tasks SET worker_id=? WHERE id=?").run(id, id);
    db.updateBotRun(id, { workerId: id });
    db.appendWorkerAudit({ workerId: id, action: "release" });
    db.releaseWorker(id);
    expect(() => prepareReturn(db.getWorker(id)!, id)).toThrow(/手动释放/);
    expect(db.getWorker(id)?.released_at).toBeTruthy();
  });

  it("旧客户端仍可凭原 requestId 找到同一条接续指令，另一轮不能占用该编号", () => {
    const worker = "return-compat";
    const input = { prompt: "核对接口", requestId: "legacy-request" };
    const first = db.enqueueWorkerInstruction(worker, { ...input, returnAttemptId: "first" });
    expect(db.enqueueWorkerInstruction(worker, input)).toMatchObject({ duplicated: true, instruction: { id: first.instruction.id } });
    expect(() => db.enqueueWorkerInstruction(worker, { ...input, returnAttemptId: "another" })).toThrow(/其他轮次/);
    expect(db.listWorkerInstructions(worker)).toHaveLength(1);
  });

  it("待决定与待验收不被历史记录挤到下一页或清理", () => {
    const id = "retention";
    const attemptId = start(id);
    finish(id, attemptId);
    for (let i=0; i<4; i++) {
      const runId = "other-" + i;
      db.createBotRun({ id: runId, automationId: id, botId: "owner", prompt: "旧记录", projectPath: home,
        triggerType: "manual", status: i === 0 ? "waiting_input" : "failed" });
      db.db.prepare("UPDATE bot_runs SET created_at=? WHERE id=?").run(Date.now()+i+1, runId);
    }
    const first = db.listBotRuns({ automationId: id, prioritizeOpen: true, limit: 2 });
    expect(first.runs.map(r => r.id)).toEqual(["other-0", id]);
    db.pruneBotRuns(id, 1);
    expect(db.getBotRun("other-0")).toBeDefined();
    expect(db.getBotRun("other-1")).toBeUndefined();
    expect(view(id).review?.state).toBe("pending");
    runtime.review(id, attemptId, "accepted");
    db.pruneBotRuns(id, 1);
    expect(db.getBotRun(id)).toBeUndefined();
  });

  it("未落盘的结果不能验收，恢复后只生成一次回执", () => {
    const id = "rollback";
    const attemptId = start(id);
    db.db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON task_events BEGIN SELECT RAISE(ABORT, 'rollback'); END");
    try { expect(() => finish(id, attemptId)).toThrow("rollback"); }
    finally { db.db.exec("DROP TRIGGER fail"); }
    expect(view(id).review).toBeUndefined();
    expect(() => runtime.review(id, attemptId, "accepted")).toThrow();
    attempts.prepareRecovery(db.getTask(id)!, attemptId)?.();
    expect(view(id).review).toMatchObject({ state: "pending", attemptId });
    expect(runtime.review(id, attemptId, "accepted").review?.state).toBe("accepted");
  });
});
