import { describe, expect, it } from "vitest";
import {
  BOT_AVATAR_MOTION_BUDGET,
  BOT_AVATAR_MOTION_MIN_PX,
  botAvatarMotionDelayMs,
  botVisualStateFromRuntime,
  shouldAnimateBotAvatar
} from "./bot-avatar-state";

describe("botVisualStateFromRuntime", () => {
  it("把群成员状态映射到五种头像可见状态", () => {
    expect(botVisualStateFromRuntime("running")).toBe("working");
    expect(botVisualStateFromRuntime("awaiting_approval")).toBe("waiting");
    expect(botVisualStateFromRuntime("waiting_input")).toBe("waiting");
    expect(botVisualStateFromRuntime("queued")).toBe("waiting");
    expect(botVisualStateFromRuntime("completed")).toBe("done");
    expect(botVisualStateFromRuntime("failed")).toBe("error");
  });

  it("兼容 BotRunStatus 的 waiting_approval 词表", () => {
    expect(botVisualStateFromRuntime("waiting_approval")).toBe("waiting");
  });

  it("空闲类状态统一收敛到 idle", () => {
    for (const state of ["idle", "cancelled", "interrupted", "released"]) {
      expect(botVisualStateFromRuntime(state)).toBe("idle");
    }
  });

  it("缺省与未知状态退回 idle，不猜状态", () => {
    expect(botVisualStateFromRuntime(undefined)).toBe("idle");
    expect(botVisualStateFromRuntime(null)).toBe("idle");
    expect(botVisualStateFromRuntime("")).toBe("idle");
    expect(botVisualStateFromRuntime("some_future_state")).toBe("idle");
  });
});

describe("shouldAnimateBotAvatar", () => {
  it("小于动效门槛的尺寸一律静态（xs / sm）", () => {
    expect(shouldAnimateBotAvatar({ state: "working", sizePx: 20 })).toBe(false);
    expect(shouldAnimateBotAvatar({ state: "working", sizePx: 24 })).toBe(false);
    expect(BOT_AVATAR_MOTION_MIN_PX).toBe(32);
  });

  it("达到门槛的尺寸按状态播放", () => {
    expect(shouldAnimateBotAvatar({ state: "idle", sizePx: 64 })).toBe(false);
    expect(shouldAnimateBotAvatar({ sizePx: 64 })).toBe(false);
    for (const state of ["working", "waiting", "done", "error"] as const) {
      expect(shouldAnimateBotAvatar({ state, sizePx: 32 })).toBe(true);
      expect(shouldAnimateBotAvatar({ state, sizePx: 64 })).toBe(true);
    }
  });

  it("列表预算耗尽时强制静态（animated=false）", () => {
    expect(shouldAnimateBotAvatar({ state: "working", sizePx: 64, animated: false })).toBe(false);
  });

  it("非法尺寸不崩，直接降级为静态", () => {
    expect(shouldAnimateBotAvatar({ state: "working", sizePx: Number.NaN })).toBe(false);
    expect(shouldAnimateBotAvatar({ state: "working", sizePx: Number.POSITIVE_INFINITY })).toBe(false);
  });

  it("同屏预算为 4，供列表按序号降级", () => {
    expect(BOT_AVATAR_MOTION_BUDGET).toBe(4);
  });
});

describe("botAvatarMotionDelayMs", () => {
  it("同一角色每次渲染相位一致，不会闪", () => {
    const first = botAvatarMotionDelayMs("rabbit");
    expect(botAvatarMotionDelayMs("rabbit")).toBe(first);
    expect(botAvatarMotionDelayMs("rabbit")).toBe(first);
  });

  it("不同角色相位被打散，避免整排边框同步闪烁", () => {
    const seeds = ["cat", "bear", "frog", "duck", "octo", "fox", "rabbit", "sloth"];
    const delays = new Set(seeds.map((seed) => botAvatarMotionDelayMs(seed)));
    expect(delays.size).toBeGreaterThan(1);
  });

  it("延迟落在工作状态的脉冲周期内且为负值（从中途开始播）", () => {
    for (const seed of ["cat", "sloth", "bot", "🦊"]) {
      const delay = botAvatarMotionDelayMs(seed);
      expect(delay).toBeLessThanOrEqual(0);
      expect(delay).toBeGreaterThan(-1400);
    }
  });

  it("空种子不产生偏移", () => {
    expect(botAvatarMotionDelayMs(undefined)).toBe(0);
    expect(botAvatarMotionDelayMs("")).toBe(0);
    expect(botAvatarMotionDelayMs("   ")).toBe(0);
  });
});
