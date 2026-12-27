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

it("recovers after a 1.65s history outage and merges the final live answer exactly once", async () => {
  vi.useFakeTimers();
  try {
    const live: Record<string, unknown>[] = [];
    const start = Date.now();
    const event = { type: "task.finished", status: "completed", taskId: "t", round: 1, finalAnswer: "visible" };
    const failed = vi.fn();
    const read = readTaskDetail("t", async () => {
      if (Date.now() - start < 1650) throw new Error("offline");
      return { events: [{ seq: 1, event: { type: "task.started" } }, { seq: 2, event }] };
    }, () => true, live, failed);
    await vi.advanceTimersByTimeAsync(700);
    live.push({ ...event, seq: 2 });
    await vi.advanceTimersByTimeAsync(2200);
    const detail = await read;
    expect(failed).toHaveBeenCalledWith(true);
    expect(detail?.items.filter(i => i.kind === "finished")).toHaveLength(1);
    expect(JSON.stringify(detail?.finalAnswers)).toContain("visible");
    expect(detail?.syncError).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("bounds failed reads and cancels retries when a newer generation takes over", async () => {
  vi.useFakeTimers();
  try {
    const fetch = vi.fn(async () => { throw new Error("offline"); });
    const onFailure = vi.fn();
    const read = readTaskDetail("t", fetch, () => true, [], onFailure);
    await vi.runAllTimersAsync();
    expect(await read).toBeUndefined();
    expect(onFailure).toHaveBeenLastCalledWith(false);
    expect(fetch).toHaveBeenCalledTimes(5);
    let current = true;
    const stale = readTaskDetail("t", fetch, () => current, [], () => { current = false; });
    await vi.runAllTimersAsync();
    expect(await stale).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(6);
  } finally {
    vi.useRealTimers();
  }
});
