import { expect, test } from "vitest";
import {
  anchorScrollTop,
  captureScrollAnchor,
  clearScrollAnchor,
  isPinnedToBottom,
  maxScrollTop,
  readScrollAnchor,
  restoreScrollAnchor,
  SCROLL_PIN_THRESHOLD_PX,
  storeScrollAnchor
} from "./scroll-anchor";

test("treats positions inside the pin threshold as pinned to bottom", () => {
  expect(isPinnedToBottom({ scrollTop: 700, scrollHeight: 1000, clientHeight: 100 })).toBe(false);
  expect(isPinnedToBottom({ scrollTop: 830, scrollHeight: 1000, clientHeight: 100 })).toBe(true);
  // 内容不足一屏时算贴底
  expect(isPinnedToBottom({ scrollTop: 0, scrollHeight: 40, clientHeight: 100 })).toBe(true);
  // 阈值可调
  expect(isPinnedToBottom({ scrollTop: 800, scrollHeight: 1000, clientHeight: 100 }, 120)).toBe(true);
});

test("restores pinned anchors to the newest bottom, including newly appended content", () => {
  const anchor = captureScrollAnchor({ scrollTop: 900, scrollHeight: 1000, clientHeight: 100 });
  expect(anchor.pinned).toBe(true);
  // 离开期间又来了新消息：scrollHeight 变大，仍然落到底部
  const el = { scrollTop: 0, scrollHeight: 1400, clientHeight: 100 };
  expect(restoreScrollAnchor(el, anchor)).toBe(1300);
  expect(el.scrollTop).toBe(1300);
});

test("restores history offsets and clamps them when content got shorter", () => {
  const anchor = captureScrollAnchor({ scrollTop: 300, scrollHeight: 1000, clientHeight: 100 });
  expect(anchor).toEqual({ pinned: false, top: 300 });

  const same = { scrollTop: 0, scrollHeight: 1000, clientHeight: 100 };
  expect(restoreScrollAnchor(same, anchor)).toBe(300);

  // 内容变短（例如折叠了步骤块）：收敛到合法范围，不会停在空白处
  const shorter = { scrollTop: 0, scrollHeight: 400, clientHeight: 100 };
  expect(restoreScrollAnchor(shorter, anchor)).toBe(300);
  const muchShorter = { scrollTop: 0, scrollHeight: 150, clientHeight: 100 };
  expect(restoreScrollAnchor(muchShorter, anchor)).toBe(50);
});

test("falls back to bottom when there is no anchor yet", () => {
  expect(maxScrollTop({ scrollTop: 0, scrollHeight: 300, clientHeight: 100 })).toBe(200);
  expect(maxScrollTop({ scrollTop: 0, scrollHeight: 60, clientHeight: 100 })).toBe(0);
  expect(anchorScrollTop(null, { scrollTop: 0, scrollHeight: 300, clientHeight: 100 })).toBe(200);
  expect(anchorScrollTop(undefined, { scrollTop: 0, scrollHeight: 60, clientHeight: 100 })).toBe(0);
});

test("stores anchors per key so a remounted container can recover them", () => {
  storeScrollAnchor("task-a", { pinned: false, top: 420 });
  storeScrollAnchor("task-b", { pinned: true, top: 0 });
  expect(readScrollAnchor("task-a")).toEqual({ pinned: false, top: 420 });
  expect(readScrollAnchor("task-b")).toEqual({ pinned: true, top: 0 });
  expect(readScrollAnchor("task-missing")).toBeNull();

  clearScrollAnchor("task-a");
  expect(readScrollAnchor("task-a")).toBeNull();
  expect(readScrollAnchor("task-b")).toEqual({ pinned: true, top: 0 });
  clearScrollAnchor("task-b");

  // 存储有上限，长期运行不会无限增长
  for (let i = 0; i < 200; i += 1) storeScrollAnchor(`bulk-${i}`, { pinned: true, top: 0 });
  expect(readScrollAnchor("bulk-199")).toEqual({ pinned: true, top: 0 });
  expect(readScrollAnchor("bulk-0")).toBeNull();
});

test("uses an 80px default pin threshold", () => {
  expect(SCROLL_PIN_THRESHOLD_PX).toBe(80);
});
