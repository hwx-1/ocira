import { describe, expect, it } from "vitest";
import { advanceReply, progressIndex, retryNotice, type ReplyProgress } from "./reply-progress";

const initial: ReplyProgress = { requestId: "r", startedAt: 1_000 };

describe("ordinary and private chat process markers", () => {
  it("does not concatenate an abandoned reasoning phase into a new attempt", () => {
    const thought = advanceReply(initial, { type: "reasoning" }, 1_100);
    expect(advanceReply(thought, { type: "reasoning" }, 1_200)).toBe(thought);
    const waiting = advanceReply(thought, { type: "retry", attempt: 2, waitMs: 3_000 }, 1_300);
    expect(waiting.reasoningAt).toBeUndefined();
    expect(waiting.retry).toEqual({ attempt: 2, retryAt: 4_300 });
    const retry = advanceReply(waiting, { type: "reasoning" }, 4_500);
    expect(retry.reasoningAt).toBe(4_500);
    expect(retry.retry).toBeUndefined();
    const started = advanceReply(retry, { type: "text" }, 4_700);
    expect(advanceReply(started, { type: "text" }, 4_800)).toBe(started);
    const interrupted = advanceReply(started, { type: "retry", attempt: 1, waitMs: 500 }, 5_000);
    const resumed = advanceReply(interrupted, { type: "text" }, 6_000);
    expect(resumed.firstTextAt).toBe(4_700);
    expect(resumed.retries).toBe(2);
    expect(resumed.retry).toBeUndefined();
  });

  it("keeps cancellation terminal, and marks compaction separately", () => {
    const active = advanceReply(initial, { type: "compact", active: true }, 1_100);
    const end = advanceReply(active, { type: "done", cancelled: true }, 1_500);
    expect(end).toMatchObject({ compacting: false, cancelled: true, didCompact: true, finishedAt: 1_500 });
    expect(advanceReply(end, { type: "text" }, 2_500)).toBe(end);
    expect(retryNotice("secret", NaN, 100)).toEqual({ attempt: 1, retryAt: 100 });
  });

  it("keeps the row in the same slot through first text and message ID reconciliation", () => {
    const user = { id: 41, role: "user" };
    const assistant = { id: -1, role: "assistant" };
    expect(progressIndex([user], initial)).toBe(1);
    expect(progressIndex([user, assistant], initial)).toBe(1);
    const end = advanceReply(initial, { type: "done", cancelled: false, messageId: 42 }, 2_000);
    expect(progressIndex([user, { ...assistant, id: 42 }], end)).toBe(1);
    expect(progressIndex([user, { ...assistant, id: 43 }], end)).toBe(-1);
    expect(progressIndex([user, { ...assistant, id: 42, task: {} }], end)).toBe(-1);
  });
});
