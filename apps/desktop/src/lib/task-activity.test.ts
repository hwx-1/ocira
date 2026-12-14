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
