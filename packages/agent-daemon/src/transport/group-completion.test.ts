import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-group-completion-"));
const botId = "bot_reporter";
const output = "补丁已生成，附验证日志";
let db: typeof import("../db/sqlite.js").daemonDb;
let DaemonControlHub: typeof import("./ws-server.js").DaemonControlHub;
let createGroupBoardTools: typeof import("../system/group-board.js").createGroupBoardTools;
let publishBoardTaskForDispatch: typeof import("../system/group-board.js").publishBoardTaskForDispatch;

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "test.db"));
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  ({ DaemonControlHub } = await import("./ws-server.js"));
  ({ createGroupBoardTools, publishBoardTaskForDispatch } = await import("../system/group-board.js"));
  const { remoteManager } = await import("../system/remote.js");
  vi.spyOn(remoteManager, "notifyEvent").mockResolvedValue(undefined);
  db.createBot({ id: botId, name: "Reporter", avatar: "", persona: "Test", preferredModelId: null, directory: home });
}, 30_000);

afterAll(() => {
  vi.restoreAllMocks();
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it("settles the board, messages and dependencies exactly once even if writing the receipt fails", async () => {
  const item = await reportedTask("rollback");
  db.db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON task_events
    WHEN json_extract(NEW.event_json,'$.type')='task.finished' BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
  try { item.finish("completed"); } finally { db.db.exec("DROP TRIGGER fail_receipt"); }
  expect(db.getTask(item.taskId)?.status).toBe("running");
  expect(item.board()?.status).toBe("submitted");
  expect(item.child()?.status).toBe("waiting_dependency");
  expect(item.updates).not.toContain("completed");
  expect(item.messages().filter(m => m.kind === "result")).toHaveLength(0);
  const { recoverInterruptedTaskEvents } = await import("../system/startup-recovery.js");
  recoverInterruptedTaskEvents();
  recoverInterruptedTaskEvents();
  expect(item.board()?.status).toBe("completed");
  expect(item.child()?.status).toBe("open");
  expect(item.messages().filter(m => m.meta?.boardAction === "completed")).toHaveLength(1);
  expect(item.messages().filter(m => m.meta?.boardAction === "published")).toHaveLength(1);
});

async function reportedTask(key: string, report: "completed" | "failed" | "none" = "completed") {
  const groupId = "group_" + key, taskId = "task_" + key, boardTaskId = "board_" + key;
  const prompt = "修改代码并运行相关检查";
  db.createGroup({ id: groupId, name: "Group", projectPath: home, isolation: "local" });
  db.addGroupMember(groupId, botId);
  db.createTask({ id: taskId, prompt, workspacePath: home, isolation: "local", status: "running", groupId, botId });
  db.createGroupBoardTask({ id: boardTaskId, groupId, title: "Patch", instruction: prompt });
  const childId = "child_" + key;
  db.createGroupBoardTask({ id: childId, groupId, title: "Check", instruction: "Check delivery", prerequisiteId: boardTaskId });

  // Keep the actual tool, task settlement, broadcast and group projection. No server or dispatcher.
  const { hub, updates } = hubFor(taskId);
  const tools = createGroupBoardTools({
    taskId, groupId, botId, botName: "Reporter",
    appendMessage: row => hub.appendGroupBoardMessage({ groupId, ...row }),
    boardUpdated: task => hub.emitBoardUpdated(task)
  });
  const call = (name: string, args: Record<string, unknown>) =>
    tools[name].execute!(args, { toolCallId: "call_" + name, messages: [] });
  expect(await call("group.claimTask", { boardTaskId })).toMatchObject({ claimed: true });
  if (report !== "none") await call("group.completeTask", { boardTaskId, output, status: report,
    ...(report === "failed" && { error: "检查不通过" }) });

  return {
    finish: (status: "completed" | "failed" | "cancelled" | "waiting_input") => hub.finishTask(taskId, status),
    board: () => db.getGroupBoardTask(boardTaskId),
    messages: () => db.getGroupMessages(groupId),
    updates, taskId, child: () => db.getGroupBoardTask(childId), hub
  };
}

it("keeps a submitted group summary provisional until its task succeeds", async () => {
  const item = await reportedTask("success");
  expect(db.getTask(item.taskId)?.status).toBe("running");
  expect.soft(item.board()?.completedAt).toBeNull();
  expect.soft(item.updates).not.toContain("completed");
  expect.soft(item.messages().some(m => m.meta?.boardAction === "completed")).toBe(false);
  expect(item.board()?.status).toBe("submitted");
  expect(item.child()?.status).toBe("waiting_dependency");

  item.finish("completed");
  expect(item.board()).toMatchObject({ status: "completed", output });
  expect(item.updates.filter(status => status === "completed")).toHaveLength(1);
  expect(item.messages().filter(m => m.kind === "result").map(m => m.meta?.status)).toEqual(["completed"]);
  expect(item.messages().filter(m => m.meta?.boardAction === "completed")).toHaveLength(1);
  expect(item.child()?.status).toBe("open");
});

it.each(["failed", "cancelled"] as const)("never announces group success when the task ends %s", async status => {
  const item = await reportedTask(status);
  item.finish(status);
  expect(db.getTask(item.taskId)?.status).toBe(status);
  expect.soft(item.board()?.status).toBe(status);
  expect.soft(item.updates).not.toContain("completed");
  expect.soft(item.messages().some(m => m.meta?.boardAction === "completed")).toBe(false);
  expect(item.messages().filter(m => m.kind === "result").map(m => m.meta?.status)).toEqual([status]);
});

it("does not settle the claimed item while the worker awaits input", async () => {
  const item = await reportedTask("input");
  item.finish("waiting_input");
  expect(db.getTask(item.taskId)?.status).toBe("waiting_input");
  expect(item.board()).toMatchObject({ taskId: item.taskId, claimedByBotId: botId, completedAt: null });
  expect(item.board()).toMatchObject({ status: "claimed", output: null });
  expect(item.child()?.status).toBe("waiting_dependency");
  expect(item.updates).not.toContain("completed");
  expect(item.messages().filter(m => m.kind === "result")).toHaveLength(0);
});

it.each(["failed", "none"] as const)("blocks delivery and downstream work after report %s", async report => {
  const item = await reportedTask("blocked_" + report, report);
  expect(item.board()?.completedAt).toBeNull();
  expect(item.child()?.status).toBe("waiting_dependency");
  item.finish("completed");
  expect(db.getTask(item.taskId)?.status).toBe("failed");
  expect(item.board()).toMatchObject({ status: "failed", output: null });
  expect(item.child()).toMatchObject({ status: "failed", taskId: null });
  expect(item.messages().some(m => m.meta?.boardAction === "completed")).toBe(false);
});

it("settles a dispatched board row: 派活落板的条目在 worker 终态回写 completed 并广播", async () => {
  const item = await dispatchedTask("auto");
  expect(item.dispatched).toMatchObject({ status: "claimed", taskId: item.taskId, claimedByBotId: botId });
  expect(item.updates).not.toContain("completed");
  item.finish("completed");
  expect(item.board()).toMatchObject({ status: "completed" });
  expect(item.updates.filter((status) => status === "completed")).toHaveLength(1);
});

it("marks a dispatched board row failed with the worker error", async () => {
  const item = await dispatchedTask("auto_fail");
  item.finish("failed");
  expect(item.board()).toMatchObject({ status: "failed" });
  expect(item.updates).toContain("failed");
  expect(item.updates).not.toContain("completed");
});

it("settles a dispatched board row paused by a decision gate", async () => {
  const item = await dispatchedTask("gate_paused", "none");
  expect(db.setGroupBoardTaskPendingApproval(item.dispatched.id, "等待决策门拍板：选哪个目录")?.status)
    .toBe("pending_approval");
  expect(db.reviewGroupBoardTask(item.dispatched.id, "approved", "选项 A")?.status).toBe("approved");
  item.finish("completed");
  expect(item.board()).toMatchObject({ status: "completed" });
  expect(item.updates).toContain("completed");
});

function hubFor(taskId: string) {
  const updates: string[] = [];
  const hub = Object.assign(Object.create(DaemonControlHub.prototype), {
    distributedTaskCallbacks: new Map(),
    activeTasks: new Map([[taskId, { started: true, preparationStarted: false }]]),
    groupTasks: new Map(), groupTaskStartedNodes: new Map(), eventCountSincePrune: 0,
    keepAwake: { release() {} }, hasOnlineClients: () => true,
    scheduleRowsChanged() {}, scheduleBoardAutoDispatch() {}, relayWorkerEvent() {},
    emit(event: { type: string; task?: { status: string } }) {
      if (event.type === "group.board.updated" && event.task) updates.push(event.task.status);
    }
  });
  hub.activeTasks.get(taskId).input = { requestId: "e6b7a21e-8c22-49e9-a572-fcf302ca63ce", round: 1,
      sections: [{ nodeId: "node", questions: [{question: "选择哪一个目录？"}] }] };
  return { hub, updates };
}

/** 派活已创建 task+worker，再由 publishBoardTaskForDispatch 落一条 claimed 任务板记录。 */
async function dispatchedTask(key: string, report: "completed" | "failed" | "none" = "completed") {
  const groupId = "group_" + key, taskId = "task_" + key;
  db.createGroup({ id: groupId, name: "Group", projectPath: home, isolation: "local" });
  db.addGroupMember(groupId, botId);
  db.createTask({ id: taskId, prompt: "执行自动派发任务", workspacePath: home, isolation: "local", status: "running", groupId, botId });
  const published = publishBoardTaskForDispatch({
    groupId, botId, botName: "Reporter", taskId, publisher: botId,
    title: "自动派发任务", instruction: "执行自动派发任务"
  });
  expect(published?.created).toBe(true);
  const initial = published!.task;
  const { hub, updates } = hubFor(taskId);
  const tools = createGroupBoardTools({
    taskId, groupId, botId, botName: "Reporter",
    appendMessage: row => hub.appendGroupBoardMessage({ groupId, ...row }),
    boardUpdated: task => hub.emitBoardUpdated(task)
  });
  const call = (name: string, args: Record<string, unknown>) =>
    tools[name].execute!(args, { toolCallId: "call_" + name, messages: [] });
  if (report !== "none") await call("group.completeTask", { output, status: report,
    ...(report === "failed" && { error: "检查不通过" }) });
  return {
    finish: (status: "completed" | "failed" | "cancelled" | "waiting_input") => hub.finishTask(taskId, status),
    board: () => db.getGroupBoardTask(published!.task.id),
    dispatched: initial,
    messages: () => db.getGroupMessages(groupId),
    updates, taskId, hub
  };
}
