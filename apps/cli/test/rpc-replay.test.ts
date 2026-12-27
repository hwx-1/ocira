import { test } from "node:test";
import assert from "node:assert/strict";
import { CliRpcClient } from "../src/rpc-client.js";

test("a live event cannot move the CLI cursor past the unfinished reconnect page", async () => {
  const client = new CliRpcClient("ws://unused");
  const harness = client as unknown as {
    lastSeq: number;
    resync(): Promise<void>;
    consumeEvent(event: { type: string; seq: number }): void;
  };
  harness.lastSeq = 3;
  const seen: (number | string)[] = [];
  client.onEvent(event => seen.push("seq" in event ? Number(event.seq) : event.type));
  const calls: number[] = [];
  client.call = async <T>(method: string, params?: Record<string, unknown>) => {
    if (method === "approval.list") return [{approvalId: "a", taskId: "t", actionType: "terminal.complete"}] as T;
    const after = Number(params?.sinceSeq);
    calls.push(after);
    if (after === 3) harness.consumeEvent({type: "task.finished", seq: 10});
    const seq = after === 3 ? 5 : 8;
    return { events: [{seq, event: {type: "task.progress"}}], nextSinceSeq: seq, hasMore: seq === 5 } as T;
  };
  await harness.resync();
  assert.deepEqual(calls, [3, 5]);
  assert.deepEqual(seen, [5, 8, 10, "approval.required"]);
  assert.equal(harness.lastSeq, 10);
});

test("transport deadlines remove pending calls and distinguish unconfirmed sends", async t => {
  const client = new CliRpcClient("ws://unused");
  await assert.rejects(client.call("task.start", { requestId: "once" }), { acceptance: "not_sent", requestId: "once" });
  const state = client as unknown as { ws: { readyState: number; send(payload: string): void }; pending: Map<number, unknown> };
  const sent: string[] = [];
  state.ws = { readyState: 1, send: payload => sent.push(payload) };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timeout = assert.rejects(client.call("task.start", { requestId: "once", prompt: "hello" }), {
    code: -32000, source: "transport", acceptance: "unknown", requestId: "once", retryable: false
  });
  assert.equal(JSON.parse(sent[0]).params.requestId, "once");
  t.mock.timers.tick(120001);
  await timeout;
  assert.equal(state.pending.size, 0);
});
