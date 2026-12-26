import { afterEach, expect, it, vi } from "vitest";
import { GroupReplyDraft, watchGroupReply } from "./group-reply-draft.js";

afterEach(() => vi.useRealTimers());

it("bounds silence per Bot across retries without cutting off active reasoning or long answers", () => {
  vi.useFakeTimers();
  const stalled = watchGroupReply();
  const live = watchGroupReply();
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
