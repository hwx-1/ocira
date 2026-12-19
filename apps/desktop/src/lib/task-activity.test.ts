import { expect, test } from "vitest";
import {
  emptyTaskUnreadState,
  sortTasksByActivity,
  syncTaskUnread,
  taskActivityTime,
  type TaskUnreadState
} from "./task-activity";

const HOUR = 3_600_000;
const now = 1_700_000_000_000;

test("activity time prefers last activity over creation time", () => {
  expect(taskActivityTime({ createdAt: now - 7 * HOUR, updatedAt: now })).toBe(now);
  // 老数据 updatedAt 缺失 / 更早：回落到创建时间
  expect(taskActivityTime({ createdAt: now - HOUR, updatedAt: 0 })).toBe(now - HOUR);
  expect(taskActivityTime({ createdAt: now - HOUR, updatedAt: undefined as unknown as number })).toBe(now - HOUR);
});

test("a 7h-old thread that gets a new message jumps back to the top", () => {
  const old = { id: "old", createdAt: now - 7 * HOUR, updatedAt: now };
  const fresh = { id: "fresh", createdAt: now - HOUR, updatedAt: now - HOUR };
  const middle = { id: "middle", createdAt: now - 3 * HOUR, updatedAt: now - 3 * HOUR };
  expect(sortTasksByActivity([fresh, middle, old]).map((t) => t.id)).toEqual(["old", "fresh", "middle"]);
});

test("sort keeps creation time as a stable tiebreaker", () => {
  const a = { id: "a", createdAt: now - 2 * HOUR, updatedAt: now - HOUR };
  const b = { id: "b", createdAt: now - HOUR, updatedAt: now - HOUR };
  expect(sortTasksByActivity([a, b]).map((t) => t.id)).toEqual(["b", "a"]);
});

function run(state: TaskUnreadState, tasks: Array<{ id: string; status: string }>, viewingTaskId: string | null = null) {
  return syncTaskUnread({ prev: state, tasks: tasks as never, viewingTaskId });
}

test("first snapshot never marks anything unread", () => {
  const state = run(emptyTaskUnreadState(), [{ id: "t1", status: "completed" }]);
  expect([...state.unread]).toEqual([]);
});

test("a task that finishes while the user is elsewhere becomes unread", () => {
  let state = run(emptyTaskUnreadState(), [{ id: "t1", status: "running" }]);
  state = run(state, [{ id: "t1", status: "completed" }], null);
  expect([...state.unread]).toEqual(["t1"]);
});

test("a task that finishes while the user is watching it stays read", () => {
  let state = run(emptyTaskUnreadState(), [{ id: "t1", status: "running" }]);
  state = run(state, [{ id: "t1", status: "completed" }], "t1");
  expect([...state.unread]).toEqual([]);
});

test("opening the thread clears its unread dot; re-running clears it too", () => {
  let state = run(emptyTaskUnreadState(), [{ id: "t1", status: "queued" }]);
  state = run(state, [{ id: "t1", status: "completed" }], null);
  expect([...state.unread]).toEqual(["t1"]);
  state = run(state, [{ id: "t1", status: "completed" }], "t1");
  expect([...state.unread]).toEqual([]);

  state = run(emptyTaskUnreadState(), [{ id: "t2", status: "running" }]);
  state = run(state, [{ id: "t2", status: "completed" }], null);
  expect([...state.unread]).toEqual(["t2"]);
  // 用户在别的端又续跑了这个会话
  state = run(state, [{ id: "t2", status: "running" }], null);
  expect([...state.unread]).toEqual([]);
});

test("archived tasks drop their unread dot and stale status", () => {
  let state = run(emptyTaskUnreadState(), [{ id: "t1", status: "running" }]);
  state = run(state, [{ id: "t1", status: "completed" }], null);
  state = run(state, [], null);
  expect([...state.unread]).toEqual([]);
  expect(state.statuses.size).toBe(0);
});

test("returns the same object when nothing changed", () => {
  const first = run(emptyTaskUnreadState(), [{ id: "t1", status: "completed" }]);
  const second = run(first, [{ id: "t1", status: "completed" }], null);
  expect(second).toBe(first);
});

test("failed tasks become unread when finishing off-screen and clear on click", () => {
  let state = run(emptyTaskUnreadState(), [{ id: "t1", status: "running" }]);
  state = run(state, [{ id: "t1", status: "failed" }], null);
  expect([...state.unread]).toEqual(["t1"]);
  // 点击进入失败会话后红点立即消失
  state = run(state, [{ id: "t1", status: "failed" }], "t1");
  expect([...state.unread]).toEqual([]);
});

test("simplifyTaskTitle and displayTaskTitle distill verbose prompts into concise titles", async () => {
  const { simplifyTaskTitle, displayTaskTitle } = await import("@myagent/protocol-sdk");
  expect(
    simplifyTaskTitle(
      "本轮存在未完成节点（3 个）：核对现状与定位审批闸门代码、修复完全访问模式仍弹手动同意的问题、运行真实测试与静态检查验证修复。原因：AI_ToolExecutionError: Error executing tool fs_readFile"
    )
  ).toBe("核对现状与定位审批闸门代码");
  expect(simplifyTaskTitle("请帮我查看一下 /Users/hhhwenxin/XORE/my-agent-platform/src/app.ts 的结构吧。")).toBe(
    "查看一下 app.ts 的结构"
  );
  expect(simplifyTaskTitle("Please help me fix the login bug in auth.ts")).toBe("fix the login bug in auth.ts");
  expect(displayTaskTitle({ title: "自定义标题", prompt: "很长的原始提示词" })).toBe("自定义标题");
  expect(displayTaskTitle({ title: null, prompt: "你现在查看所有分支工作树，然后把所有修改进行合并提交推送到远端" })).toBe(
    "查看所有分支工作树"
  );
});
