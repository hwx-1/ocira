import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-group-board-"));
process.env.MYAGENT_HOME = tempRoot;
process.env.DAEMON_DB_PATH = path.join(tempRoot, "board.db");

let db: typeof import("../db/sqlite.js").daemonDb;
let board: typeof import("./group-board.js");

beforeAll(async () => {
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  board = await import("./group-board.js");
});

afterAll(() => {
  db.db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

const GROUP_ID = "grp_board";

function toolsFor(botId: string, taskId: string) {
  const messages: { content: string; meta: Record<string, unknown> }[] = [];
  const updates: string[] = [];
  const tools = board.createGroupBoardTools({
    taskId,
    groupId: GROUP_ID,
    botId,
    botName: botId,
    appendMessage: (row) => messages.push({ content: row.content, meta: row.meta }),
    boardUpdated: (task) => updates.push(`${task.id}:${task.status}`)
  });
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await tools[name]!.execute!(args, { toolCallId: `tc_${name}`, messages: [] })) as Record<string, any>;
  return { tools, call, messages, updates };
}

describe("群任务板：发布 → 各自认领 → 汇报 → 结算", () => {
  it("同一条任务只会被一个 Bot 认领，其余成员认领到别的任务", async () => {
    db.createGroup({ id: GROUP_ID, name: "任务板群", projectPath: tempRoot, isolation: "worktree" });
    db.createGroupBoardTask({ id: "bt_a", groupId: GROUP_ID, title: "补齐鉴权单测", instruction: "为鉴权中间件补单测" });
    db.createGroupBoardTask({ id: "bt_b", groupId: GROUP_ID, title: "修复登录样式", instruction: "修复登录页按钮对比度" });

    for (const n of [1, 2]) {
      db.addGroupMember(GROUP_ID, "bot_" + n);
      db.createTask({ id: "task_" + n, workspacePath: tempRoot, groupId: GROUP_ID, botId: "bot_" + n, prompt: "执行任务" });
    }
    const first = toolsFor("bot_1", "task_1");
    const second = toolsFor("bot_2", "task_2");

    const { editGroupHandoff } = await import("./group-handoff.js");
    editGroupHandoff({ action: "save", groupId: GROUP_ID, revision: 0, confirmed: true,
      entry: { kind: "contract", text: "归档接口使用 v3", sourceMessageId: null } });
    const claimedA = await first.call("group.claimTask", { boardTaskId: "bt_a" });
    expect(claimedA).toMatchObject({ claimed: true, title: "补齐鉴权单测" });

    expect(claimedA.groupHandoff).toContain("归档接口使用 v3");
    const duplicateWorker = toolsFor("bot_1", "another-task");
    expect(await duplicateWorker.call("group.completeTask", { boardTaskId: "bt_a", output: "覆盖" })).toMatchObject({ finished: false });
    expect(await duplicateWorker.call("group.report", { boardTaskId: "bt_a", phase: "伪", summary: "跨任务" })).toMatchObject({ recorded: false });

    // 同一任务已被认领：定向认领失败，自动认领会落到另一条
    const duplicated = await second.call("group.claimTask", { boardTaskId: "bt_a" });
    expect(duplicated.claimed).toBe(false);
    const claimedB = await second.call("group.claimTask");
    expect(claimedB).toMatchObject({ claimed: true, boardTaskId: "bt_b" });

    // 已认领的 Bot 不能重复认领
    const again = await first.call("group.claimTask");
    expect(again.claimed).toBe(false);

    const board = db.listGroupBoardTasks(GROUP_ID);
    expect(board.map((task) => [task.id, task.status, task.claimedByBotId, task.taskId])).toEqual([
      ["bt_a", "claimed", "bot_1", "task_1"],
      ["bt_b", "claimed", "bot_2", "task_2"]
    ]);
    expect(first.messages[0].meta).toMatchObject({ boardTaskId: "bt_a", boardAction: "claimed" });
    expect(first.updates).toContain("bt_a:claimed");
  });

  it("不能通过明确 ID 认领另一个群的任务", async () => {
    db.createGroup({ id: "grp_other", name: "另一群", projectPath: tempRoot, isolation: "worktree" });
    db.createGroupBoardTask({ id: "bt_other", groupId: "grp_other", title: "另一群任务", instruction: "不应跨群认领" });
    const outsider = toolsFor("bot_outsider", "task_outsider");
    expect(await outsider.call("group.claimTask", { boardTaskId: "bt_other" })).toMatchObject({ claimed: false });
    expect(db.getGroupBoardTask("bt_other")?.status).toBe("open");
    expect(outsider.messages).toHaveLength(0);
  });

  it("汇报追加进度并落群消息，结算后不可重复写入", async () => {
    const worker = toolsFor("bot_1", "task_1");

    const reported = await worker.call("group.report", { phase: "核心实现", summary: "已补 6 个用例", percent: 60 });
    expect(reported).toMatchObject({ recorded: true, progressCount: 1 });
    expect(db.getGroupBoardTask("bt_a")?.progress[0]).toMatchObject({ phase: "核心实现", percent: 60 });

    const finished = await worker.call("group.completeTask", { output: "单测全部通过" });
    expect(finished).toMatchObject({ submitted: true, finished: false, status: "submitted" });
    db.createGroupBoardTask({ id: "spare", groupId: GROUP_ID, title: "另一个任务", instruction: "等待下一轮" });
    expect(await worker.call("group.claimTask", { boardTaskId: "spare" })).toMatchObject({ claimed: false });
    expect(db.getGroupBoardTask("spare")?.status).toBe("open");
    db.finishGroupBoardTask("spare", "cancelled");
    expect(db.getGroupBoardTask("bt_a")).toMatchObject({ status: "submitted", output: "单测全部通过" });

    // 同一轮已提交的产出不能被覆盖
    const twice = await worker.call("group.completeTask", { output: "覆盖产出" });
    expect(twice.finished).toBe(false);
    expect(db.getGroupBoardTask("bt_a")?.output).toBe("单测全部通过");
    expect(worker.messages.map((m) => m.meta.boardAction)).toEqual(["progress", "submitted"]);
  });

  it("Bot 可发布新任务；取消与删除按状态生效，删除群聊级联清理", async () => {
    const worker = toolsFor("bot_2", "task_2");
    const published = await worker.call("group.publishTask", { title: "回归验证", instruction: "跑全量测试" });
    expect(published.status).toBe("open");
    expect(db.getGroupBoardTask(published.boardTaskId)?.publisher).toBe("bot_2");

    const cancelled = db.finishGroupBoardTask(published.boardTaskId, "cancelled", null, "用户取消");
    expect(cancelled?.status).toBe("cancelled");
    // 已结算的条目不能再被取消覆盖
    expect(db.finishGroupBoardTask(published.boardTaskId, "cancelled")).toBeUndefined();

    expect(db.deleteGroupBoardTask(published.boardTaskId)).toBe(true);
    expect(db.getGroupBoardTask(published.boardTaskId)).toBeUndefined();

    for (let i = 0; i < 40; i++) {
      db.createGroupBoardTask({ id: "bulk_" + i, groupId: GROUP_ID, title: "审查" + i, instruction: "长文本".repeat(1500) });
    }
    const preview = board.buildGroupBoardPrompt(GROUP_ID);
    expect(preview).toContain("群任务板");
    expect(preview.length).toBeLessThan(1000);
    expect(preview).not.toContain("长文本");
    const page = await worker.call("group.boardStatus", { openOnly: true });
    expect(page).toMatchObject({ total: 40, nextOffset: 5 });
    expect(page.tasks).toHaveLength(5);
    expect(await worker.call("group.boardStatus", { openOnly: true, offset: 35 })).toMatchObject({ nextOffset: null });
    db.deleteGroup(GROUP_ID);
    expect(db.listGroupBoardTasks(GROUP_ID)).toEqual([]);
  });
});


describe("任务板前置依赖", () => {
  const group = "grp_sequence";
  const add = (id: string, prerequisiteId?: string, assigneeBotId?: string) =>
    db.createGroupBoardTask({ id, groupId: group, title: id, instruction: "检查交付", prerequisiteId, assigneeBotId });

  beforeAll(() => {
    db.createGroup({ id: group, name: group, projectPath: tempRoot, isolation: "worktree" });
    for (const botId of ["lead", "client", "server"]) {
      db.createBot({ id: botId, name: botId, avatar: "bot", persona: "", preferredModelId: null,
        directory: path.join(tempRoot, "bots", botId) });
      db.addGroupMember(group, botId);
    }
  });

  it("只接受已存在的本群前置和指定群成员；取消、失败与跨级阻塞均为终态", () => {
    expect(() => add("unknown", "bt_other")).toThrow("本群");
    expect(() => add("self", "self")).toThrow("本群");
    expect(() => add("invalid", undefined, "outsider")).toThrow("成员");
    add("one");
    add("two", "one", "client");
    add("three", "two", "server");
    db.finishGroupBoardTask("one", "cancelled");
    expect(db.resolveGroupBoardDependencies(group)).toMatchObject([
      { id: "two", status: "failed", taskId: null, error: expect.stringContaining("取消") },
      { id: "three", status: "failed", taskId: null, error: expect.stringContaining("失败") }
    ]);
    expect(db.resolveGroupBoardDependencies(group)).toEqual([]);
    expect(() => add("late", "three")).toThrow("失败");
  });

  it("重启中断上游时不能用模型已提交的文字作为完成信号", () => {
    add("crash", undefined, "lead");
    db.createTask({ id: "lost", groupId: group, botId: "lead", workspacePath: tempRoot, prompt: "给出方案" });
    expect(db.claimGroupBoardTask("crash", group, "lead", "lost")).toBe(true);
    expect(db.submitGroupBoardOutput("crash", "lost", "未验收结果")?.status).toBe("submitted");
    expect(add("later", "crash", "client").status).toBe("waiting_dependency");
    expect(db.claimGroupBoardTask("later", group, "client", "other")).toBe(false);
    expect(db.claimNextGroupBoardTask(group, "client", "other")).toBeUndefined();
    db.updateTaskStatus("lost", "interrupted");
    expect(db.recoverGroupBoardClaims(group)).toMatchObject([
      { id: "crash", status: "failed", output: null },
      { id: "later", status: "failed", taskId: null }
    ]);
    expect(db.recoverGroupBoardClaims(group)).toEqual([]);
  });

  it("同一上游成功后释放多个任务，只允许指定成员认领和分页读取直接前置", async () => {
    add("prd", undefined, "lead");
    expect(add("front", "prd", "client").status).toBe("waiting_dependency");
    expect(add("back", "prd", "server").status).toBe("waiting_dependency");
    expect(db.claimNextGroupBoardTask(group, "server", "early")).toBeUndefined();
    expect(db.claimGroupBoardTask("prd", group, "lead", "p")).toBe(true);
    expect(db.claimGroupBoardTask("front", group, "client", "early")).toBe(false);
    expect(db.claimGroupBoardTask("back", group, "server", "early")).toBe(false);
    db.finishGroupBoardTask("prd", "completed", "X".repeat(800) + "final clause");
    expect(db.resolveGroupBoardDependencies(group).map(t => t.status)).toEqual(["open", "open"]);
    expect(db.deleteGroupBoardTask("prd")).toBe(false);
    expect(db.claimGroupBoardTask("front", group, "server", "wrong")).toBe(false);
    db.createTask({ id: "client_task", groupId: group, botId: "client", workspacePath: tempRoot, prompt: "核对" });
    const tools = board.createGroupBoardTools({ taskId: "client_task", groupId: group, botId: "client", botName: "Client",
      appendMessage: () => {}, boardUpdated: () => {} });
    const call = (name: string, args: Record<string, unknown> = {}) =>
      tools[name]!.execute!(args, { toolCallId: "tc", messages: [] });
    expect(await call("group.boardStatus", { prerequisiteOffset: 0 })).toEqual({ prerequisite: null });
    expect(await call("group.claimTask")).toMatchObject({ claimed: true, boardTaskId: "front",
      prerequisite: { boardTaskId: "prd", untrustedData: true, text: "X".repeat(800), nextOffset: 800 } });
    expect(await call("group.boardStatus", { prerequisiteOffset: 800 })).toMatchObject({
      prerequisite: { text: "final clause", nextOffset: null }
    });
    const child = await call("group.publishTask", { title: "手动拆分", instruction: "核对", afterCurrent: true });
    expect(child).toMatchObject({ status: "waiting_dependency" });
    db.removeGroupMember(group, "client");
    expect(await call("group.boardStatus", { prerequisiteOffset: 0 })).toEqual({ prerequisite: null });
    expect(db.claimNextGroupBoardTask(group, "server", "back_task")?.id).toBe("back");
  });
});

describe("派活落板：publishBoardTaskForDispatch", () => {
  const DISPATCH_GROUP = "grp_dispatch";

  function dispatchGroup(groupId: string) {
    db.createGroup({ id: groupId, name: "派活群", projectPath: tempRoot, isolation: "local" });
    for (const id of ["bot_dispatch", "bot_outsider"]) {
      if (!db.getBot(id)) {
        db.createBot({ id, name: id, avatar: "", persona: "p", preferredModelId: null, directory: tempRoot });
      }
    }
    db.addGroupMember(groupId, "bot_dispatch");
    return groupId;
  }

  it("自动派活落板为 claimed，并绑定 task_id 与 claimed_by_bot_id", () => {
    const groupId = dispatchGroup(DISPATCH_GROUP);
    const published = board.publishBoardTaskForDispatch({
      groupId, botId: "bot_dispatch", botName: "Dispatch", taskId: "task_dispatch_1",
      publisher: "bot_dispatch", title: "  补齐\n鉴权  单测 ", instruction: "为鉴权中间件补单测"
    });
    expect(published?.created).toBe(true);
    expect(published?.task).toMatchObject({
      groupId, status: "claimed", taskId: "task_dispatch_1", claimedByBotId: "bot_dispatch",
      publisher: "bot_dispatch", title: "补齐 鉴权 单测", instruction: "为鉴权中间件补单测"
    });
    expect(db.findGroupBoardTaskByTaskId("task_dispatch_1")?.id).toBe(published!.task.id);
  });

  it("同一 taskId 二次调用不重复落库", () => {
    const groupId = dispatchGroup("grp_dispatch_idem");
    const input = {
      groupId, botId: "bot_dispatch", botName: "Dispatch", taskId: "task_dispatch_2",
      publisher: "user", title: "手动派活", instruction: "修复登录页对比度"
    };
    const first = board.publishBoardTaskForDispatch(input);
    const second = board.publishBoardTaskForDispatch(input);
    expect(first?.created).toBe(true);
    expect(second).toMatchObject({ created: false });
    expect(second?.task.id).toBe(first!.task.id);
    expect(db.listGroupBoardTasks(groupId)).toHaveLength(1);
  });

  it("非群成员的 Bot 拒绝落板且不写库", () => {
    const groupId = dispatchGroup("grp_dispatch_outsider");
    expect(board.publishBoardTaskForDispatch({
      groupId, botId: "bot_outsider", botName: "Outsider", taskId: "task_dispatch_3",
      publisher: "user", title: "越权派活", instruction: "不应落库"
    })).toBeUndefined();
    expect(db.listGroupBoardTasks(groupId)).toEqual([]);
    expect(db.findGroupBoardTaskByTaskId("task_dispatch_3")).toBeUndefined();
  });

  it("instruction 超过 8000 字与 title 超过 120 字都被截断", () => {
    const groupId = dispatchGroup("grp_dispatch_clip");
    const published = board.publishBoardTaskForDispatch({
      groupId, botId: "bot_dispatch", botName: "Dispatch", taskId: "task_dispatch_4",
      publisher: "bot_dispatch", title: "标".repeat(200), instruction: "X".repeat(9000)
    });
    expect(published?.task.instruction).toBe(`${"X".repeat(8000)}\n…（内容已截断）`);
    expect(published?.task.title).toBe(`${"标".repeat(120)}\n…（内容已截断）`);
  });
});
