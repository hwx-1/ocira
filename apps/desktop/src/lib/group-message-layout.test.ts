import { describe, expect, it } from "vitest";
import type { GroupMessageView } from "./workspace-types";
import {
  GROUP_MESSAGE_GROUP_WINDOW_MS,
  estimateMessageLines,
  groupMessageSenderKey,
  layoutGroupMessages,
  messageTimeLabel,
  shouldCollapseMessage
} from "./group-message-layout";

const base = (patch: Partial<GroupMessageView>): GroupMessageView => ({
  id: 1,
  groupId: "g1",
  sender: "user",
  botId: null,
  kind: "text",
  content: "内容",
  taskId: null,
  meta: null,
  createdAt: 0,
  ...patch
});

describe("layoutGroupMessages", () => {
  it("首条消息展示身份并带时间标签", () => {
    const layouts = layoutGroupMessages([base({ id: 1, createdAt: 1000 })]);
    expect(layouts.get(1)).toEqual({ groupStart: true, showIdentity: true, showTimeDivider: true });
  });

  it("同一发送者 5 分钟内连续发言合并为一组，仅首条展示头像与名称", () => {
    const layouts = layoutGroupMessages([
      base({ id: 1, sender: "bot", botId: "b1", createdAt: 1000 }),
      base({ id: 2, sender: "bot", botId: "b1", createdAt: 1000 + 60_000 }),
      base({ id: 3, sender: "bot", botId: "b1", createdAt: 1000 + 2 * 60_000 })
    ]);
    expect(layouts.get(1)).toMatchObject({ groupStart: true, showIdentity: true });
    expect(layouts.get(2)).toMatchObject({ groupStart: false, showIdentity: false, showTimeDivider: false });
    expect(layouts.get(3)).toMatchObject({ groupStart: false, showIdentity: false, showTimeDivider: false });
  });

  it("超过 5 分钟视为新组并插入时间分隔", () => {
    const layouts = layoutGroupMessages([
      base({ id: 1, sender: "bot", botId: "b1", createdAt: 1000 }),
      base({ id: 2, sender: "bot", botId: "b1", createdAt: 1000 + GROUP_MESSAGE_GROUP_WINDOW_MS })
    ]);
    expect(layouts.get(2)).toEqual({ groupStart: true, showIdentity: true, showTimeDivider: true });
  });

  it("不同发送者交替发言各自开组（用户 → Bot → 用户）", () => {
    const layouts = layoutGroupMessages([
      base({ id: 1, sender: "user", createdAt: 1000 }),
      base({ id: 2, sender: "bot", botId: "b1", createdAt: 2000 }),
      base({ id: 3, sender: "bot", botId: "b2", createdAt: 3000 }),
      base({ id: 4, sender: "user", createdAt: 4000 })
    ]);
    expect([1, 2, 3, 4].map((id) => layouts.get(id)?.groupStart)).toEqual([true, true, true, true]);
    expect([1, 2, 3, 4].map((id) => layouts.get(id)?.showIdentity)).toEqual([true, true, true, true]);
  });

  it("非文本消息打断连续发言：其后的同发送者重新展示身份", () => {
    const layouts = layoutGroupMessages([
      base({ id: 1, sender: "bot", botId: "b1", createdAt: 1000 }),
      base({ id: 2, sender: "bot", botId: "b1", kind: "progress", createdAt: 2000 }),
      base({ id: 3, sender: "bot", botId: "b1", createdAt: 3000 })
    ]);
    expect(layouts.get(2)).toEqual({ groupStart: true, showIdentity: false, showTimeDivider: false });
    expect(layouts.get(3)).toEqual({ groupStart: true, showIdentity: true, showTimeDivider: false });
  });

  it("系统消息不展示身份但独立成组", () => {
    const layouts = layoutGroupMessages([
      base({ id: 1, sender: "system", createdAt: 1000 }),
      base({ id: 2, sender: "system", createdAt: 2000 })
    ]);
    expect(layouts.get(1)).toEqual({ groupStart: true, showIdentity: false, showTimeDivider: true });
    expect(layouts.get(2)).toEqual({ groupStart: true, showIdentity: false, showTimeDivider: false });
  });

  it("时间戳乱序不回退成负间隔合并", () => {
    const layouts = layoutGroupMessages([
      base({ id: 1, sender: "bot", botId: "b1", createdAt: 10_000 }),
      base({ id: 2, sender: "bot", botId: "b1", createdAt: 5_000 })
    ]);
    expect(layouts.get(2)).toMatchObject({ groupStart: false, showIdentity: false, showTimeDivider: false });
  });

  it("缺少 botId 的 Bot 消息仍按 bot 身份合并", () => {
    expect(groupMessageSenderKey({ sender: "bot", botId: null })).toBe("bot:");
    expect(groupMessageSenderKey({ sender: "user", botId: "b1" })).toBe("user");
    expect(groupMessageSenderKey({ sender: "system", botId: "b1" })).toBe("system");
  });
});

describe("messageTimeLabel", () => {
  const now = new Date(2026, 4, 20, 15, 30, 0).getTime();

  it("当天显示今天 HH:mm", () => {
    expect(messageTimeLabel(new Date(2026, 4, 20, 9, 5).getTime(), now)).toBe("今天 09:05");
  });

  it("前一天显示昨天 HH:mm", () => {
    expect(messageTimeLabel(new Date(2026, 4, 19, 23, 59).getTime(), now)).toBe("昨天 23:59");
  });

  it("同年更早显示 M月D日 HH:mm", () => {
    expect(messageTimeLabel(new Date(2026, 0, 3, 8, 0).getTime(), now)).toBe("1月3日 08:00");
  });

  it("跨年显示完整年月日", () => {
    expect(messageTimeLabel(new Date(2025, 11, 31, 22, 15).getTime(), now)).toBe("2025年12月31日 22:15");
  });
});

describe("shouldCollapseMessage", () => {
  it("短消息不折叠", () => {
    expect(shouldCollapseMessage("这是一条普通消息")).toBe(false);
  });

  it("超过 12 行折叠", () => {
    const text = Array.from({ length: 13 }, (_, i) => `第 ${i + 1} 行`).join("\n");
    expect(estimateMessageLines(text)).toBe(13);
    expect(shouldCollapseMessage(text)).toBe(true);
  });

  it("单段超长软换行也折叠", () => {
    expect(shouldCollapseMessage("字".repeat(600))).toBe(true);
    expect(shouldCollapseMessage("字".repeat(400))).toBe(false);
  });

  it("空内容不折叠", () => {
    expect(estimateMessageLines("   ")).toBe(0);
    expect(shouldCollapseMessage("   ")).toBe(false);
  });
});
