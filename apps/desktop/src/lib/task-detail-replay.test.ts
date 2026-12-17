import { expect, it, vi } from "vitest";
import { readTaskDetail } from "./task-detail-replay";

it("reads past eight pages, suppresses cross-task events and merges live events by sequence", async () => {
  const page = vi.fn(async (since: number) => ({
    events: [{ seq: since + 1, event: { type: "task.started", taskId: "t" } }],
    hasMore: since < 10, historyPruned: since === 0
  }));
  const detail = await readTaskDetail("t", page, () => true, [
    { type: "task.finished", status: "failed", seq: 9, taskId: "t" },
    { type: "task.finished", status: "cancelled", seq: 12, taskId: "other" },
    { type: "task.finished", status: "waiting_input", seq: 13, taskId: "t" }
  ]);
  expect(page).toHaveBeenCalledTimes(11);
  expect(detail).toMatchObject({ lastSeq: 13, historyPruned: true, finished: "waiting_input", loaded: true });
  expect(detail?.items.filter(i => i.kind === "finished")).toHaveLength(1);
});

it("discards a read invalidated by editing or reconnecting", async () => {
  let current = true;
  const detail = await readTaskDetail("t", async () => {
    current = false;
    return { events: [{ seq: 1, event: { type: "task.finished", taskId: "t", status: "completed" } }] };
  }, () => current, []);
  expect(detail).toBeUndefined();
});
