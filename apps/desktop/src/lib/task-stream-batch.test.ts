import { afterEach, describe, expect, it, vi } from "vitest";
import { createTaskStreamBatch } from "./task-stream-batch";
import { STREAM_FLUSH_MS } from "./group-stream-coalesce";
import { applyTaskEvent, emptyDetail, type TaskDetail } from "./workspace-types";

const chunk = (seq: number) => ({
  seq, timestamp: seq * 10, type: "dag.node_update", nodeId: "n", status: "running", chunkKind: "text", outputChunk: String(seq)
});

function fixture() {
  vi.useFakeTimers();
  let details: Record<string, TaskDetail> = { a: emptyDetail(true), b: emptyDetail(true) };
  const publish = vi.fn((update: (prev: typeof details) => typeof details) => { details = update(details); });
  return { ...createTaskStreamBatch(publish), publish, get: (id: string) => details[id] };
}

afterEach(() => vi.useRealTimers());

describe("task stream", () => {
  it("shows the first text immediately and bounds publications across concurrent tasks", () => {
    const { push, get, publish } = fixture();
    push("a", chunk(1));
    expect(get("a").nodes.n.resultText).toBe("1");
    for (let i = 2; i <= 100; i++) {
      push("a", chunk(i));
      push("b", chunk(i));
    }
    expect(publish).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(STREAM_FLUSH_MS);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(get("a").nodes.n.resultText).toBe("1" + get("b").nodes.n.resultText);
    expect(get("b").lastSeq).toBe(100);
    vi.runAllTimers();
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("matches replay even for duplicate seq, corrections and a terminal event before the timer", () => {
    const { push, get } = fixture();
    const events = [chunk(1), chunk(2), chunk(2),
      { ...chunk(3), outputChunk: "", textCorrection: { removeChars: 1, text: "更正" } },
      chunk(4), chunk(5), { ...chunk(6), outputChunk: "", status: "completed" }];
    for (const event of events) push("a", event);
    expect(get("a")).toEqual(events.reduce<TaskDetail>(applyTaskEvent, emptyDetail(true)));
    expect(get("a").nodes.n.resultText).toBe("1更正45");
    expect(vi.getTimerCount()).toBe(0);
  });
});
