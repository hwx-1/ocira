import { describe, expect, it } from "vitest";
import { JUMP_TO_LATEST_THRESHOLD, isNearBottom, unreadDelta } from "./useJumpToLatest";

describe("isNearBottom", () => {
  it("贴底（含容差内）为 true", () => {
    expect(isNearBottom({ scrollTop: 900, scrollHeight: 1400, clientHeight: 500 })).toBe(true);
    // 还差 60px，仍在默认阈值 80 以内
    expect(isNearBottom({ scrollTop: 840, scrollHeight: 1400, clientHeight: 500 })).toBe(true);
  });

  it("上滑离开底部后为 false", () => {
    expect(isNearBottom({ scrollTop: 300, scrollHeight: 1400, clientHeight: 500 })).toBe(false);
  });

  it("内容不足一屏时视为贴底", () => {
    expect(isNearBottom({ scrollTop: 0, scrollHeight: 200, clientHeight: 500 })).toBe(true);
  });

  it("阈值可覆盖，默认阈值为 80", () => {
    const metrics = { scrollTop: 820, scrollHeight: 1400, clientHeight: 500 };
    expect(JUMP_TO_LATEST_THRESHOLD).toBe(80);
    // 距底 80px：默认阈值内
    expect(isNearBottom(metrics)).toBe(true);
    // 收紧阈值后判定为离开底部
    expect(isNearBottom(metrics, 40)).toBe(false);
  });
});

describe("unreadDelta", () => {
  it("离开底部后累计新增条数", () => {
    expect(unreadDelta(12, 10)).toBe(2);
    expect(unreadDelta(11, 10)).toBe(1);
  });

  it("没有新增（撤回 / 重渲染）时不为负", () => {
    expect(unreadDelta(10, 10)).toBe(0);
    expect(unreadDelta(8, 10)).toBe(0);
  });

  it("忽略小数尾巴", () => {
    expect(unreadDelta(3, 1)).toBe(2);
    expect(unreadDelta(0.5, 0)).toBe(0);
  });
});
