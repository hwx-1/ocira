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
    expect(finished).toMatchObject({ finished: true, status: "completed" });
    expect(db.getGroupBoardTask("bt_a")).toMatchObject({ status: "completed", output: "单测全部通过" });

    // 终态条目不会被重复结算覆盖
    const twice = await worker.call("group.completeTask", { output: "覆盖产出" });
    expect(twice.finished).toBe(false);
    expect(db.getGroupBoardTask("bt_a")?.output).toBe("单测全部通过");
    expect(worker.messages.map((m) => m.meta.boardAction)).toEqual(["progress", "completed"]);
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

    expect(board.buildGroupBoardPrompt(GROUP_ID)).toContain("群任务板");
    db.deleteGroup(GROUP_ID);
    expect(db.listGroupBoardTasks(GROUP_ID)).toEqual([]);
  });
});
