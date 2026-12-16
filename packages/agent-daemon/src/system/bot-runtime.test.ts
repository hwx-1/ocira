import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-bot-runtime-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "runtime.db");

let db: typeof import("../db/sqlite.js").daemonDb;
let BotRuntime: typeof import("./bot-runtime.js").BotRuntime;
let runtime: InstanceType<typeof BotRuntime>;
let dispatched = 0;

beforeAll(async () => {
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  ({ BotRuntime } = await import("./bot-runtime.js"));
  db.createBot({
    id: "bot_runtime", name: "Runtime", avatar: "🤖", expertId: "expert", persona: "",
    preferredModelId: null, directory: path.join(home, "bots", "runtime"), projectPath: home
  });
  runtime = new BotRuntime({
    dispatch: ({ runId }) => {
      dispatched += 1;
      const n = dispatched;
      return { runId, workerId: `worker_${n}`, taskId: `task_${n}`, status: "accepted" };
    },
    cancelTask: () => undefined,
    emit: () => undefined
  });
});

afterAll(() => {
  runtime.stop();
  db.db.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function automation(id: string, triggerType: "manual" | "schedule" = "manual") {
  return db.createBotAutomation({
    id, botId: "bot_runtime", name: id, prompt: "检查并修复", enabled: true, triggerType,
    projectPath: home, isolation: "worktree", schedule: triggerType === "schedule" ? "0 9 * * *" : null,
    timezone: "Asia/Shanghai", nextRunAt: null, webhookToken: null, webhookSigningKey: null,
    webhookFilter: {}, requireSignature: true
  });
}

describe("BotRuntime 运行生命周期", () => {
  it("触发后关联任务，审批与终态只推进一次", () => {
    const auto = automation("auto_life");
    const created = runtime.trigger({ automationId: auto.id, source: "manual" });
    expect(created.run.status).toBe("running");
    expect(created.run.taskId).toBe("task_1");

    runtime.onTaskEvent("task_1", "approval.required", { approvalId: "a1" });
    expect(db.getBotRun(created.run.id)?.status).toBe("waiting_approval");
    runtime.onTaskEvent("task_1", "approval.resolved", { approvalId: "a1", approved: true });
    expect(db.getBotRun(created.run.id)?.status).toBe("running");

    runtime.onTaskEvent("task_1", "task.finished", { status: "waiting_input" });
    expect(db.getBotRun(created.run.id)).toMatchObject({ status: "waiting_input", finished_at: null });
    runtime.onTaskEvent("task_1", "task.started");
    expect(db.getBotRun(created.run.id)?.status).toBe("running");

    db.upsertDagNode({ id: "task_1:final", taskId: "task_1", expertId: "test", status: "completed", outputPayload: "修复完成" });
    runtime.onTaskEvent("task_1", "task.finished", { status: "completed" });
    expect(db.getBotRun(created.run.id)?.status).toBe("completed");
    expect(db.getBotRun(created.run.id)?.result).toBe("修复完成");
    runtime.onTaskEvent("task_1", "task.finished", { status: "failed" });
    expect(db.getBotRun(created.run.id)?.status).toBe("completed");
  });

  it("同一调度键幂等，重叠运行默认跳过", () => {
    const auto = automation("auto_overlap", "schedule");
    const first = runtime.trigger({ automationId: auto.id, source: "schedule", scheduledAt: 1_700_000_000_000 });
    const duplicate = runtime.trigger({ automationId: auto.id, source: "schedule", scheduledAt: 1_700_000_000_000 });
    expect(duplicate.duplicated).toBe(true);
    expect(duplicate.run.id).toBe(first.run.id);

    const second = runtime.trigger({ automationId: auto.id, source: "schedule", scheduledAt: 1_700_000_060_000 });
    expect(second.run.status).toBe("skipped");
    expect(dispatched).toBe(2); // 只有第一个运行和上一用例各派发一次
  });

  it("重启把未结束运行标记 interrupted", () => {
    const auto = automation("auto_restart");
    const created = runtime.trigger({ automationId: auto.id, source: "manual" });
    expect(db.interruptOrphanedBotRuns()).toBeGreaterThan(0);
    expect(db.getBotRun(created.run.id)?.status).toBe("interrupted");
  });

  it("子任务继承安全上下文，policy 模式不强制人工", async () => {
    const { inheritedTaskSecurity, botRequiresManualApproval } = await import("./bot-runtime.js");
    const parent = { botId: "bot_runtime", requirePlanApproval: 1, untrustedEvent: 1 } as any;
    expect(inheritedTaskSecurity(parent)).toEqual({ botId: "bot_runtime", requirePlanApproval: true, untrustedEvent: true });
    expect(botRequiresManualApproval(parent)).toBe(true);
    expect(botRequiresManualApproval({ ...parent, requirePlanApproval: 0 })).toBe(false);
    expect(botRequiresManualApproval({ ...parent, botId: null })).toBe(false);
  });

  it("真实 task.spawn 派生路径继承父任务安全字段", async () => {
    db.createTask({
      id: "task_parent_security", prompt: "parent", workspacePath: home, status: "running",
      botId: "bot_runtime", requirePlanApproval: true, untrustedEvent: true,
      execution: {
        prompt: "parent", attachmentIds: [],
        modelSelection: { preferredModelId: "locked", strict: true, reasoningEffort: "high" }
      }
    });
    const { DaemonControlHub } = await import("../transport/ws-server.js");
    const spawn = (DaemonControlHub.prototype as unknown as {
      spawnSubTask: (this: unknown, params: Record<string, unknown>) => { taskId: string };
    }).spawnSubTask;
    const fake = { pumpQueue: () => undefined, broadcast: () => undefined };
    const child = spawn.call(fake, { parentTaskId: "task_parent_security", workspaceRoot: home, prompt: "child" });
    const row = db.getTask(child.taskId);
    expect(row?.botId).toBe("bot_runtime");
    expect(row?.requirePlanApproval).toBe(1);
    expect(row?.untrustedEvent).toBe(1);
    const selection = { preferredModelId: "locked", strict: true, reasoningEffort: "high" };
    expect(db.getTaskRound(child.taskId, 1)?.modelSelection).toEqual(selection);

    const resume = (DaemonControlHub.prototype as unknown as {
      continueQueuedFollowUp(this: unknown, taskId: string): Promise<void>;
    }).continueQueuedFollowUp;
    const hub = {
      ...fake, resumingFollowUps: new Map(), launchTask: () => undefined,
      buildFollowUpContext: () => ({ prompt: "follow up" })
    };
    db.updateTaskStatus(child.taskId, "completed");
    db.enqueueFollowUp(child.taskId, { prompt: "follow up", attachmentIds: [] });
    await resume.call(hub, child.taskId);
    expect(db.getTaskRound(child.taskId, 2)?.modelSelection).toEqual(selection);
    const next = { preferredModelId: "other", strict: true, reasoningEffort: "low" as const };
    db.updateTaskStatus(child.taskId, "completed");
    db.enqueueFollowUp(child.taskId, { prompt: "next", attachmentIds: [], context: { modelSelection: next } });
    await resume.call(hub, child.taskId);
    expect(db.getTaskRound(child.taskId, 3)?.modelSelection).toEqual(next);
  });

  it("声明式过滤支持事件名和点路径", async () => {
    const { webhookMatches } = await import("./bot-runtime.js");
    const filter = { events: ["issues"], rules: [{ path: "action", op: "equals" as const, value: "opened" }] };
    expect(webhookMatches(filter, { action: "opened" }, "issues")).toBe(true);
    expect(webhookMatches(filter, { action: "closed" }, "issues")).toBe(false);
    expect(webhookMatches(filter, { action: "opened" }, "push")).toBe(false);
  });
});
