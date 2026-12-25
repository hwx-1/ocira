import { describe, expect, it } from "vitest";
import { TurnTiming, timing } from "../context/turn-timing.js";

describe("turn timing (local numeric diagnostics only)", () => {
  it("isolates overlapping answers and never stores provider metadata", async () => {
    let ms = 100;
    const chat = new TurnTiming(() => ms);
    const task = new TurnTiming(() => ms);
    await Promise.all([
      chat.run(async () => {
        await Promise.resolve();
        const t = timing()!;
        expect(t).toBe(chat);
        t.call(); t.attempt();
        t.relay('ocira-prep;dur=5, ocira-first;dur=13, ocira-attempts;desc="2", secret-key');
        t.relay('ocira-prep;dur=900, ocira-first;dur=900, ocira-attempts;desc="3"');
        ms += 20; t.mark("firstSignalMs");
        ms += 40; t.mark("firstTextMs");
        ms += 1; t.mark("firstTextMs");
      }),
      task.run(async () => {
        await Promise.resolve();
        const t = timing()!;
        expect(t).toBe(task);
        t.fallback();
        t.relay('ocira-prep;dur=-30, ocira-first;dur=13, ocira-attempts;desc="2"');
      })
    ]);
    expect(timing()).toBeUndefined();
    expect(chat.snapshot()).toMatchObject({
      calls: 1, attempts: 1, firstAttemptMs: 0, firstSignalMs: 20, firstTextMs: 60, engineMs: 61,
      relayPrepareMs: 5, relayFirstMs: 13, relayAttempts: 2, fallbacks: 0
    });
    expect(task.snapshot()).toMatchObject({ calls: 0, attempts: 0, fallbacks: 1 });
    expect(task.snapshot()).not.toHaveProperty("relayFirstMs");
    expect(Object.values(chat.snapshot()).every(Number.isSafeInteger)).toBe(true);
    expect(Object.values(task.snapshot()).every(Number.isSafeInteger)).toBe(true);
  });

  it("separates retry wait, planning and overlapping summary time", () => {
    let ms = 0;
    const trace = new TurnTiming(() => ms);
    const planned = trace.plan();
    ms = 12; planned();
    const waited = trace.retry();
    ms = 32; waited();
    trace.compact(true); trace.summary();
    ms = 39; trace.compact(true); trace.summary();
    ms = 51; trace.compact(false);
    ms = 55; trace.compact(false);
    expect(trace.snapshot()).toMatchObject({ engineMs: 55, plans: 1, planMs: 12, retries: 1,
      retryWaitMs: 20, summaries: 2, compactionMs: 23 });
    expect(trace.snapshot()).not.toHaveProperty("firstTextMs");
  });
});
