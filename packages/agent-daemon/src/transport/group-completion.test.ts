import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-group-completion-"));
const botId = "bot_reporter";
const output = "补丁已生成，附验证日志";
let db: typeof import("../db/sqlite.js").daemonDb;
let createTestRuntime: typeof import("../testing/daemon-runtime.js").createTestRuntime;
let createGroupBoardTools: typeof import("../system/group-board.js").createGroupBoardTools;

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "test.db"));
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  ({ createTestRuntime } = await import("../testing/daemon-runtime.js"));
  ({ createGroupBoardTools } = await import("../system/group-board.js"));
  const { remoteManager } = await import("../system/remote.js");
  vi.spyOn(remoteManager, "notifyEvent").mockResolvedValue(undefined);
  db.createBot({ id: botId, name: "Reporter", avatar: "", persona: "Test", preferredModelId: null, directory: path.join(home, "bots", botId) });
}, 30_000);

afterAll(() => {
  vi.restoreAllMocks();
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it("saves a stalled discussion's public prefix once and never dispatches the incomplete answer", async () => {
  const { modelPool } = await import("../model-pool/gateway.js");
  const groupId = "group_stalled";
  db.createGroup({ id: groupId, name: "Stalled", projectPath: home, isolation: "local" });
  db.addGroupMember(groupId, botId);
  const question = db.appendGroupMessage({ groupId, sender: "user", botId: null, kind: "text",
    content: "分析方案", taskId: null, meta: { mode: "chat" } });
  const hub = createTestRuntime();
  hub.terminal.keepAwake.acquire = vi.fn();
  hub.terminal.keepAwake.release = vi.fn();
  hub.autoDispatch.maybeAutoDispatchFromDiscussion = vi.fn();
  const events = vi.spyOn(hub.events, "emit");
  const model = vi.spyOn(modelPool, "streamWithFallback").mockImplementation(({ abortSignal }) => ({
    fullStream: (async function* () {
      yield { type: "text-delta", textDelta: "【思路摘要】公开概要\n已生成的正文" };
      await new Promise(resolve => abortSignal!.addEventListener("abort", resolve, { once: true }));
    })(),
    textStream: (async function* () {})(),
    usage: Promise.resolve(undefined)
  }));
  vi.useFakeTimers();
  try {
    const pending = hub.discussion.runGroupChatDiscussion({
      groupId, projectPath: home, targets: [db.getBot(botId)!], userContent: question.content, replyToId: question.id
    });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ phase: "delta", delta: "已生成的正文", replyToId: question.id }));
    expect(db.getGroupMessages(groupId)).toHaveLength(1);
    const notify = vi.fn();
    const reconnect = (id = groupId, remote = false) => hub.groups.routes["group.messages"]!({
      params: { groupId: id, includeActiveReplies: true }, reply: vi.fn(), notify, remote, clientOwner: () => remote ? undefined : "desktop"
    } as unknown as import("./rpc/context.js").RpcContext);
    db.createGroup({ id: "group_other", name: "Other", projectPath: home, isolation: "local" });
    reconnect("group_other");
    reconnect(groupId, true);
    expect(notify).not.toHaveBeenCalled();
    reconnect();
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "group.chat_stream", phase: "delta", groupId, botId, replyToId: question.id,
      replace: true, delta: "已生成的正文", summary: "公开概要"
    }));
    await vi.advanceTimersByTimeAsync(1_001);
    await pending;
    reconnect();
    expect(notify).toHaveBeenCalledOnce();
    expect(db.getGroupMessages(groupId)).toMatchObject([
      { sender: "user" },
      { sender: "bot", content: "已生成的正文\n\n（回复中断，内容未完成）", meta: { incomplete: true, replyToId: question.id } },
      { sender: "system", meta: { error: expect.stringContaining("停止等待"), replyToId: question.id } }
    ]);
    expect(hub.autoDispatch.maybeAutoDispatchFromDiscussion).not.toHaveBeenCalled();
    expect(hub.terminal.keepAwake.release).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    model.mockRestore();
    events.mockRestore();
  }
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
    appendMessage: row => hub.board.appendGroupBoardMessage({ groupId, ...row }),
    boardUpdated: task => hub.board.emitBoardUpdated(task)
  });
  const call = (name: string, args: Record<string, unknown>) =>
    tools[name].execute!(args, { toolCallId: "call_" + name, messages: [] });
  expect(await call("group.claimTask", { boardTaskId })).toMatchObject({ claimed: true });
  if (report !== "none") await call("group.completeTask", { boardTaskId, output, status: report,
    ...(report === "failed" && { error: "检查不通过" }) });

  return {
    finish: (status: "completed" | "failed" | "cancelled" | "waiting_input") => hub.tasks.lifecycle.finishTask(taskId, status),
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

it("replays a newer discussion independently of a failed worktree and preserves active tasks", async () => {
  const groupId = "group_chat_after_failure";
  const taskId = "task_failed_before_discussion";
  db.createGroup({ id: groupId, name: "Discussion", projectPath: home, isolation: "worktree" });
  db.addGroupMember(groupId, botId);
  db.createTask({ id: taskId, prompt: "Old", workspacePath: home, isolation: "worktree", status: "running", groupId, botId });
  db.db.prepare("UPDATE tasks SET updated_at=1 WHERE id=?").run(taskId);
  const hub = createTestRuntime();
  const read = (method: "group.members" | "group.messages") => {
    const reply = vi.fn();
    hub.groups.routes[method]!({ params: { groupId }, reply, clientOwner: () => "desktop" } as unknown as import("./rpc/context.js").RpcContext);
    return reply.mock.calls[0][0];
  };
  db.appendGroupMessage({ groupId, botId, sender: "bot", kind: "text", content: "Discussion", taskId: null,
    meta: { mode: "chat", replyToId: 1, thinking: "private-fixture" } });
  expect(read("group.members")).toMatchObject([{ botId, taskId, status: "running", threadId: `gth_${groupId}` }]);
  db.db.prepare("UPDATE tasks SET status='failed' WHERE id=?").run(taskId);
  expect(read("group.members")).toMatchObject([{ botId, taskId: null, status: "completed", threadId: `gth_${groupId}` }]);
  const error = "Type validation failed: Value: private-fixture";
  const topicThread = db.createGroupThread({ id: "gth_chat_err", groupId, title: "子对话" }).id;
  db.appendGroupMessage({ groupId, threadId: topicThread, botId, sender: "system", kind: "text", content: error, taskId: null,
    meta: { mode: "chat", replyToId: 2, error } });
  expect(read("group.members")).toMatchObject([{ botId, taskId: null, status: "failed", threadId: topicThread }]);
  expect(JSON.stringify(read("group.messages"))).not.toContain("private-fixture");
  expect(db.getGroupMessages(groupId, 50, undefined, topicThread).at(-1)?.content).toBe(error);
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
  item.hub.tasks.state.activeTasks.get(item.taskId)!.transcript = { content: output, publish: true };
  item.finish("completed");
  expect(item.board()).toMatchObject({ status: "completed" });
  expect(item.updates).toContain("completed");
});

function hubFor(taskId: string) {
  const updates: string[] = [];
  const hub = createTestRuntime();
  hub.terminal.keepAwake.release = vi.fn();
  hub.autoDispatch.scheduleBoardAutoDispatch = vi.fn();
  hub.workers.relayWorkerEvent = vi.fn();
  Object.assign(hub.events, {
    scheduleRowsChanged: vi.fn(),
    emit(event: { type: string; task?: { status: string } }) {
      if (event.type === "group.board.updated" && event.task) updates.push(event.task.status);
    }
  });
  Object.assign(hub.tasks.state, { activeTasks: new Map([[taskId, { started: true, preparationStarted: false }]]) });
  hub.tasks.state.activeTasks.get(taskId)!.input = { requestId: "e6b7a21e-8c22-49e9-a572-fcf302ca63ce", round: 1,
      sections: [{ nodeId: "node", questions: [{question: "选择哪一个目录？"}] }] };
  return { hub, updates };
}

/** 派活已创建 task+worker，再由 publishBoardTaskForDispatch 落一条 claimed 任务板记录。 */
async function dispatchedTask(key: string, report: "completed" | "failed" | "none" = "completed") {
  const groupId = "group_" + key, taskId = "task_" + key;
  db.createGroup({ id: groupId, name: "Group", projectPath: home, isolation: "local" });
  db.addGroupMember(groupId, botId);
  db.createTask({ id: taskId, prompt: "执行自动派发任务", workspacePath: home, isolation: "local", status: "running", groupId, botId });
  const { publishBoardTaskForDispatch } = await import("../system/group-board.js");
  const published = publishBoardTaskForDispatch({
    groupId, botId, botName: "Reporter", taskId, publisher: botId,
    title: "自动派发任务", instruction: "执行自动派发任务"
  });
  expect(published?.created).toBe(true);
  const initial = published!.task;
  const { hub, updates } = hubFor(taskId);
  const tools = createGroupBoardTools({
    taskId, groupId, botId, botName: "Reporter",
    appendMessage: row => hub.board.appendGroupBoardMessage({ groupId, ...row }),
    boardUpdated: task => hub.board.emitBoardUpdated(task)
  });
  const call = (name: string, args: Record<string, unknown>) =>
    tools[name].execute!(args, { toolCallId: "call_" + name, messages: [] });
  if (report !== "none") await call("group.completeTask", { output, status: report,
    ...(report === "failed" && { error: "检查不通过" }) });
  return {
    finish: (status: "completed" | "failed" | "cancelled" | "waiting_input") => hub.tasks.lifecycle.finishTask(taskId, status),
    board: () => db.getGroupBoardTask(published!.task.id),
    dispatched: initial,
    messages: () => db.getGroupMessages(groupId),
    updates, taskId, hub
  };
}
