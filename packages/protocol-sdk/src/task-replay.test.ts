import { expect, it, vi } from "vitest";
import { drainTaskEvents } from "./task-replay.js";

it("drains multiple pages through filtered rows without dropping non-contiguous task sequences", async () => {
  const read = vi.fn()
    .mockResolvedValueOnce({ events: [{ seq: 10 }], nextSinceSeq: 12, hasMore: true, historyPruned: true })
    .mockResolvedValueOnce({ events: [], nextSinceSeq: 13, hasMore: true })
    .mockResolvedValueOnce({ events: [{ seq: 18 }], nextSinceSeq: 18, hasMore: false });
  const seen: number[] = [];
  const reset = vi.fn();
  const cursor = await drainTaskEvents({ after: 2, limit: 3, fetch: read, onPruned: reset,
    onEvent: row => { seen.push(row.seq); } });
  expect(read.mock.calls.map(c => c[0])).toEqual([2, 12, 13]);
  expect(seen).toEqual([10,18]);
  expect(reset).toHaveBeenCalledTimes(1);
  expect(cursor).toBe(18);
});

it("stops on a repeated cursor from an old server and never replays a record twice", async () => {
  const read = vi.fn().mockResolvedValue({ events: [{seq: 10}, {seq: 11}] });
  const seen: number[] = [];
  const cursor = await drainTaskEvents({ after: 9, limit: 2, fetch: read, onEvent: row => { seen.push(row.seq); } });
  expect(read).toHaveBeenCalledTimes(2);
  expect(seen).toEqual([10,11]);
  expect(cursor).toBe(11);
});

it("acknowledges only consumed pages and drains the head that changed before the ACK", async () => {
  const read = vi.fn()
    .mockResolvedValueOnce({events: [], nextSinceSeq: 15, hasMore: false})
    .mockResolvedValueOnce({events: [{seq: 16}], hasMore: false});
  const seen: number[] = [];
  const ack = vi.fn(async (cursor: number) => cursor === 15 ? 16 : undefined);
  const last = await drainTaskEvents({after: 3, limit: 10, fetch: read, onPage: ack, onEvent: row => { seen.push(row.seq); }});
  expect(ack.mock.calls).toEqual([[15], [16]]);
  expect(seen).toEqual([16]);
  expect(last).toBe(16);
});

it("discards in-flight pages on device or task changes", async () => {
  let active = true;
  const notify = vi.fn();
  const cursor = await drainTaskEvents({ after: 1, limit: 10, shouldContinue: () => active,
    fetch: async () => { active = false; return { events: [{ seq: 2 }], historyPruned: true }; },
    onPage: notify, onEvent: notify, onPruned: notify });
  expect(cursor).toBe(1);
  expect(notify).not.toHaveBeenCalled();
});
