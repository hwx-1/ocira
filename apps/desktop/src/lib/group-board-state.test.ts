import { describe, expect, it } from "vitest";
import type { GroupBoardTaskView } from "./workspace-types";
import { BOARD_RESYNC_DELAY_MS, countOpenBoardTasks, needsBoardResync, upsertBoardTask } from "./group-board-state";

function task(
  id: string,
  status: GroupBoardTaskView["status"],
  fields?: Partial<GroupBoardTaskView>
): GroupBoardTaskView {
  return {
    id, groupId: "group", title: `任务 ${id}`, instruction: "核对任务板", publisher: "user", status,
    claimedByBotId: null, taskId: null, progress: [], output: null, error: null,
    createdAt: 0, updatedAt: 0, completedAt: null, ...fields
  };
}

describe("群任务板状态", () => {
  it("自动派活落板的事件在空列表上即可见，并计入待认领角标", () => {
    const tasks = upsertBoardTask([], task("auto", "open", { createdAt: 10 }));
    expect(tasks.map((t) => t.id)).toEqual(["auto"]);
    expect(countOpenBoardTasks(tasks)).toBe(1);
  });

  it("同一任务连续推送只更新不重复，进入终态后待认领计数递减", () => {
    let tasks = upsertBoardTask([], task("auto", "open", { createdAt: 10 }));
    tasks = upsertBoardTask(tasks, task("auto", "claimed", { createdAt: 10, claimedByBotId: "bot", taskId: "task" }));
    expect(tasks).toHaveLength(1);
    expect(countOpenBoardTasks(tasks)).toBe(0);
    tasks = upsertBoardTask(tasks, task("auto", "completed", {
      createdAt: 10, claimedByBotId: "bot", taskId: "task", output: "验收通过", completedAt: 50
    }));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ status: "completed", output: "验收通过" });
    expect(countOpenBoardTasks(tasks)).toBe(0);
  });

  it("失败任务保持失败态与失败原因，不会被后续事件抹掉", () => {
    let tasks = upsertBoardTask([], task("auto", "running", { createdAt: 10, taskId: "task" }));
    tasks = upsertBoardTask(tasks, task("auto", "failed", { createdAt: 10, taskId: "task", error: "执行中断" }));
    expect(tasks[0]).toMatchObject({ status: "failed", error: "执行中断" });
    expect(countOpenBoardTasks(tasks)).toBe(0);
  });

  it("自动派活与手动 @bot 派活共用一份列表，按 createdAt 稳定插入", () => {
    let tasks = upsertBoardTask([task("older", "running", { createdAt: 10 })], task("manual", "open", { createdAt: 30 }));
    tasks = upsertBoardTask(tasks, task("auto", "open", { createdAt: 20 }));
    expect(tasks.map((t) => t.id)).toEqual(["older", "auto", "manual"]);
    expect(countOpenBoardTasks(tasks)).toBe(2);
    // 同一轮重复推送不会让顺序抖动
    const again = upsertBoardTask(tasks, task("auto", "open", { createdAt: 20, updatedAt: 99 }));
    expect(again.map((t) => t.id)).toEqual(["older", "auto", "manual"]);
  });

  it("刷新/重连拿到全量快照后，再到达的事件仍只做增改，任务不丢失", () => {
    const snapshot = [task("auto", "running", { createdAt: 10, taskId: "task" }), task("manual", "open", { createdAt: 20 })];
    expect(countOpenBoardTasks(snapshot)).toBe(1);
    const afterEvent = upsertBoardTask(snapshot, task("auto", "completed", { createdAt: 10, taskId: "task", completedAt: 80 }));
    expect(afterEvent.map((t) => t.id)).toEqual(["auto", "manual"]);
    expect(countOpenBoardTasks(afterEvent)).toBe(1);
    // 快照本身不被就地修改，重新打开群/重连后再合并不会重复插入
    expect(snapshot[0].status).toBe("running");
    expect(upsertBoardTask(afterEvent, afterEvent[0]).map((t) => t.id)).toEqual(["auto", "manual"]);
  });

  it("快照还没到就收到事件时判定需要补拉，未打开过的群不补拉", () => {
    expect(needsBoardResync({ opened: true, hasSnapshot: false })).toBe(true);
    expect(needsBoardResync({ opened: true, hasSnapshot: true })).toBe(false);
    expect(needsBoardResync({ opened: false, hasSnapshot: false })).toBe(false);
    expect(BOARD_RESYNC_DELAY_MS).toBeGreaterThan(0);
  });
});
