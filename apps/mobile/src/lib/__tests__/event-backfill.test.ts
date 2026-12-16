import assert from "node:assert/strict";
import { test } from "node:test";
import { drainEventGap } from "../event-backfill";

test("超过一页的缺口会连续补拉，每页推进 ack 直到 target", async () => {
  const all = Array.from({ length: 1201 }, (_, index) => ({ seq: index + 1 }));
  const requests: Array<{ sinceSeq: number; limit: number }> = [];
  const acks: number[] = [];
  const seen: number[] = [];

  const result = await drainEventGap({
    fromSeq: 1,
    toSeq: 1201,
    pageSize: 500,
    fetchPage: async (sinceSeq, limit) => {
      requests.push({ sinceSeq, limit });
      return { events: all.filter((record) => record.seq > sinceSeq).slice(0, limit) };
    },
    onRecord: (record) => seen.push(record.seq),
    onAck: (seq) => acks.push(seq)
  });

  assert.equal(result.completed, true);
  assert.equal(result.cursor, 1201);
  assert.equal(result.pages, 3);
  assert.equal(seen.length, 1201);
  assert.deepEqual(requests.map((request) => request.sinceSeq), [0, 500, 1000]);
  assert.deepEqual(acks, [500, 1000, 1201]);
});

test("到达最初 gapTo 后仍继续读取，覆盖暂停期间丢弃的更高 seq", async () => {
  const all = Array.from({ length: 600 }, (_, index) => ({ seq: index + 1 }));
  const requests: number[] = [];
  const acks: number[] = [];
  const result = await drainEventGap({
    fromSeq: 1,
    toSeq: 500,
    pageSize: 500,
    fetchPage: async (sinceSeq, limit) => {
      requests.push(sinceSeq);
      return { events: all.filter((record) => record.seq > sinceSeq).slice(0, limit) };
    },
    onRecord: () => {},
    onAck: (seq) => acks.push(seq)
  });
  assert.equal(result.completed, true);
  assert.equal(result.cursor, 600);
  assert.equal(result.records, 600);
  assert.deepEqual(requests, [0, 500]);
  assert.deepEqual(acks, [500, 600]);
});

test("整页后即使没有更多事件也会用空页确认追平", async () => {
  const requests: number[] = [];
  const result = await drainEventGap({
    fromSeq: 1,
    pageSize: 2,
    fetchPage: async (sinceSeq) => {
      requests.push(sinceSeq);
      return { events: sinceSeq === 0 ? [{ seq: 1 }, { seq: 2 }] : [] };
    },
    onRecord: () => {},
    onAck: () => {}
  });
  assert.equal(result.completed, true);
  assert.equal(result.pages, 2);
  assert.deepEqual(requests, [0, 2]);
});

test("短页表示已追平；空页也会 ack 当前游标", async () => {
  const acks: number[] = [];
  const result = await drainEventGap({
    fromSeq: 41,
    pageSize: 500,
    fetchPage: async () => ({ events: [] }),
    onRecord: () => assert.fail("空页不应处理记录"),
    onAck: (seq) => acks.push(seq)
  });
  assert.equal(result.completed, true);
  assert.equal(result.cursor, 40);
  assert.deepEqual(acks, [40]);
});

test("游标不前进时停止，避免异常服务端导致忙循环", async () => {
  let records = 0;
  const result = await drainEventGap({
    fromSeq: 10,
    fetchPage: async () => ({ events: [{ seq: 3 }] }),
    onRecord: () => { records += 1; },
    onAck: () => {}
  });
  assert.equal(result.completed, false);
  assert.equal(result.cursor, 9);
  assert.equal(records, 1);
});

test("翻页等待时切换设备，不能回放旧事件或向新设备提交旧游标", async () => {
  let current = true;
  const result = await drainEventGap({
    fromSeq: 10, shouldContinue: () => current,
    fetchPage: async () => { current = false; return { events: [{ seq: 20 }] }; },
    onRecord: () => assert.fail("旧配对的事件"),
    onAck: () => assert.fail("旧配对的确认")
  });
  assert.deepEqual(result, { cursor: 9, completed: false, pages: 1, records: 0 });
});
