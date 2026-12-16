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
