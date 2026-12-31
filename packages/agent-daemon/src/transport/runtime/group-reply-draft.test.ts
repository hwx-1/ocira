import { afterEach, expect, it, vi } from "vitest";
import { boundedReply, GroupReplyDraft, publicReviewText, watchGroupReply } from "./group-reply-draft.js";

afterEach(() => vi.useRealTimers());

it("bounds silence per Bot across retries without cutting off active reasoning or long answers", () => {
  vi.useFakeTimers();
  const stalled = watchGroupReply();
  const live = watchGroupReply(900_000);
  vi.advanceTimersByTime(110_000);
  live.progress(false);
  vi.advanceTimersByTime(15_000);
  expect(stalled.signal.aborted).toBe(true);
  expect(live.signal.aborted).toBe(false);
  for (let i = 0; i < 10; i++) {
    live.progress(true);
    vi.advanceTimersByTime(55_000);
    expect(live.signal.aborted).toBe(false);
  }
  vi.advanceTimersByTime(5_001);
  expect(live.signal.reason.message).toContain("停止等待");
  const completed = watchGroupReply();
  completed.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("publishes a public outline separately even when the prefix is split and the answer is replayed", () => {
  vi.useFakeTimers();
  const emit = vi.fn();
  const draft = new GroupReplyDraft(emit);
  draft.append("【思");
  vi.advanceTimersByTime(35);
  expect(emit).not.toHaveBeenCalled();
  draft.append("路摘要】依据公开的接口约定");
  vi.advanceTimersByTime(35);
  expect(emit).toHaveBeenLastCalledWith({ phase: "summary", summary: "依据公开的接口约定" });
  draft.append("\n最终");
  expect(emit).toHaveBeenLastCalledWith({ phase: "delta", delta: "最终" });
  draft.append("草稿");
  expect(draft.snapshot()).toEqual({ delta: "最终", summary: "依据公开的接口约定", replace: true });
  draft.correct("新消息", 100);
  expect(emit).toHaveBeenLastCalledWith({ phase: "delta", delta: "新消息", replace: true, summary: "" });
  expect(draft.finish()).toMatchObject({ body: "新消息", summary: undefined });
  expect(vi.getTimerCount()).toBe(0);
});

it("coalesces token bursts, drains the last chunk once and never swallows a single line answer", () => {
  vi.useFakeTimers();
  const emit = vi.fn();
  const draft = new GroupReplyDraft(emit);
  draft.append("首");
  for (let i = 0; i < 200; i++) draft.append("字");
  expect(emit).toHaveBeenCalledOnce();
  expect(draft.finish().body).toBe("首" + "字".repeat(200));
  vi.runAllTimers();
  expect(emit).toHaveBeenCalledTimes(2);
  const single = new GroupReplyDraft(emit);
  single.append("【思路摘要】唯一的一行");
  expect(single.finish().body).toBe("【思路摘要】唯一的一行");
});

it("stops a provider which ignores cancellation even if it keeps announcing progress", async () => {
  vi.useFakeTimers();
  const watch = watchGroupReply();
  const close = vi.fn(async () => ({ done: true as const, value: undefined }));
  const reply = boundedReply({ [Symbol.asyncIterator]: () => ({
    next: () => new Promise<IteratorResult<string>>(() => {}), return: close
  }) }, watch.signal);
  const finished = expect(reply.next()).rejects.toThrow("已达时限");
  for (let i = 0; i < 4; i++) {
    watch.progress(true);
    await vi.advanceTimersByTimeAsync(45_000);
  }
  await finished;
  expect(close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("clears a malformed review and its outline before the read-only correction", () => {
  vi.useFakeTimers();
  const frames: unknown[] = [];
  const draft = new GroupReplyDraft(frame => frames.push(frame), publicReviewText);
  draft.append('【思路摘要】REVIEW：BLOCKED private\n第一份答复\n**REVIEW：BLOCKED private**');
  expect(draft.finish().body).toContain("private");
  expect(draft.snapshot()).toEqual({ replace: true, delta: "第一份答复", summary: "" });
  draft.reset();
  expect(draft.snapshot()).toEqual({ replace: true, delta: "", summary: "" });
  draft.append("核对完成\nREVIEW: PASS");
  expect(draft.finish().body).toBe("核对完成\nREVIEW: PASS");
  expect(JSON.stringify(frames)).not.toMatch(/private|BLOCKED|REVIEW/);
  expect(vi.getTimerCount()).toBe(0);
});

it("never sends the machine directive in streamed tokens or reconnect snapshots", () => {
  vi.useFakeTimers();
  const frames: string[] = [];
  const draft = new GroupReplyDraft(frame => frames.push(frame.delta ?? ""), publicReviewText);
  draft.append("两处仍回弹。");
  const secret = 'REVIEW: BLOCKED {"action":"work","items":[{"issue":"jump","verifyStepId":"private"}]}';
  for (const token of "\n" + secret) {
    draft.append(token);
    vi.advanceTimersByTime(33);
    expect(draft.snapshot().delta.trim()).toBe("两处仍回弹。");
  }
  expect(draft.finish().body).toContain(secret);
  expect(frames.join("").trim()).toBe("两处仍回弹。");
  expect(vi.getTimerCount()).toBe(0);
});
