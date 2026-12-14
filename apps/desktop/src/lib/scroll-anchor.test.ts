import { expect, test } from "vitest";
import { BOTTOM_ANCHOR, captureScrollAnchor, restoreScrollTop } from "./scroll-anchor";

test("a scroll position near the bottom counts as pinned", () => {
  expect(captureScrollAnchor({ scrollTop: 900, scrollHeight: 1000, clientHeight: 100 }).pinned).toBe(true);
  // 距底 60px（阈值 80）仍视为贴底
  expect(captureScrollAnchor({ scrollTop: 840, scrollHeight: 1000, clientHeight: 100 }).pinned).toBe(true);
});

test("a scroll position far from the bottom keeps its offset", () => {
  const anchor = captureScrollAnchor({ scrollTop: 120, scrollHeight: 1000, clientHeight: 100 });
  expect(anchor).toEqual({ pinned: false, top: 120 });
});

test("pinned anchors always restore to the (possibly longer) bottom", () => {
  expect(restoreScrollTop(BOTTOM_ANCHOR, { scrollHeight: 1000, clientHeight: 100 })).toBe(1000);
  // 期间又来了新消息，内容变高 → 依然贴新的底部
  expect(restoreScrollTop(BOTTOM_ANCHOR, { scrollHeight: 2400, clientHeight: 100 })).toBe(2400);
});

test("history browsing restores the original offset", () => {
  const anchor = captureScrollAnchor({ scrollTop: 500, scrollHeight: 1000, clientHeight: 100 });
  expect(restoreScrollTop(anchor, { scrollHeight: 1000, clientHeight: 100 })).toBe(500);
});

test("restored offset is clamped when the content became shorter", () => {
  const anchor = { pinned: false, top: 900 };
  expect(restoreScrollTop(anchor, { scrollHeight: 400, clientHeight: 100 })).toBe(300);
  // 内容比容器还短 → 回到 0，不会出现负偏移
  expect(restoreScrollTop(anchor, { scrollHeight: 60, clientHeight: 100 })).toBe(0);
});

test("negative offsets are normalized", () => {
  expect(captureScrollAnchor({ scrollTop: -40, scrollHeight: 1000, clientHeight: 100 })).toEqual({
    pinned: false,
    top: 0
  });
});
