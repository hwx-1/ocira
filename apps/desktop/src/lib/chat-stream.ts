import { createStore } from "zustand";
import type { ChatMessageView } from "./workspace-types";

type Phase = "chat.thinking" | "chat.delta";

// Only the draft row subscribes. Neither the protocol nor persisted history carries the store.
export function createReplyText() {
  return createStore<string>(() => "");
}
export type ReplyMessage = ChatMessageView & { liveText?: ReturnType<typeof createReplyText> };

const MAX_WINDOW_MS = 112;
const MAX_BURST = 256;
let segmenter: Intl.Segmenter | undefined;

function burstBoundaries(text: string) {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return Array.from(segmenter.segment(text), part => part.index + part.segment.length);
}

/** 首块直出。密集增量按帧合并，间歇到达的短文本分几帧显示，不为大块或结束事件排队。 */
export function createChatStream(commit: (phase: Phase, chunk: string) => void) {
  let phase: Phase | undefined;
  let buffer = "";
  let frame: number | undefined;
  let lastArrival = 0;
  let deadline = 0;
  let burstStart = 0;
  const smooth = typeof Intl.Segmenter === "function" &&
    !globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  function flush() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    const chunk = buffer;
    buffer = "";
    deadline = 0;
    if (phase && chunk) commit(phase, chunk);
  }

  function cancel() {
    buffer = "";
    phase = undefined;
    flush();
  }

  function paint() {
    const remaining = deadline - performance.now();
    if (remaining <= 16 || buffer.length < 2 || buffer.length > MAX_BURST) return flush();
    const ends = burstBoundaries(buffer);
    const count = Math.ceil(ends.length / Math.ceil(remaining / 20));
    if (count >= ends.length) return flush();
    const end = ends[count - 1];
    const chunk = buffer.slice(0, end);
    buffer = buffer.slice(end);
    frame = requestAnimationFrame(paint);
    commit(phase!, chunk);
  }

  function push(next: Phase, chunk: string) {
    if (!chunk) return;
    const now = performance.now();
    const gap = now - lastArrival;
    lastArrival = now;
    if (phase !== next) {
      flush();
      phase = next;
      commit(next, chunk);
      return;
    }
    // Never extend an existing deadline. If a fast stream resumes, catch up next frame.
    if (!buffer) {
      burstStart = now;
      if (smooth && gap >= 48 && next === "chat.delta") deadline = now + Math.min(gap, MAX_WINDOW_MS);
    } else if (now - burstStart > 12 && gap < 48) {
      deadline = 0;
    }
    buffer += chunk;
    frame ??= requestAnimationFrame(paint);
  }

  return { push, flush, cancel };
}
