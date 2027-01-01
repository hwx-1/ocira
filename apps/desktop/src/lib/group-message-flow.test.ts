import { describe, expect, it } from "vitest";
import { buildGroupMessageFlow, formatGroupTimeDivider, GROUP_TIME_DIVIDER_GAP_MS } from "./group-message-flow";

type Msg = { id: number; sender: "bot" | "user" | "system"; botId: string | null; kind: string; createdAt: number };

const at = (minute: number) => 1_700_000_000_000 + minute * 60_000;

function msg(id: number, minute: number, over: Partial<Msg> = {}): Msg {
  return { id, sender: "bot", botId: "b1", kind: "text", createdAt: at(minute), ...over };
}

describe("群聊消息流节奏", () => {
  it("首条消息永远带时间分隔，5 分钟内不重复插", () => {
    const flow = buildGroupMessageFlow([msg(1, 0), msg(2, 1), msg(3, 4)]);
    expect(flow.map((f) => f.showTime)).toEqual([true, false, false]);
  });

  it("间隔达到 5 分钟插入时间分隔并重开消息组", () => {
    const flow = buildGroupMessageFlow([
      msg(1, 0),
      msg(2, 5),
      msg(3, 5 + 0.5)
    ]);
    expect(flow.map((f) => f.showTime)).toEqual([true, true, false]);
    expect(flow.map((f) => f.groupStart)).toEqual([true, true, false]);
    expect(GROUP_TIME_DIVIDER_GAP_MS).toBe(5 * 60_000);
  });

  it("同一 Bot 连续发言只首条展示头像与名称", () => {
    const flow = buildGroupMessageFlow([msg(1, 0), msg(2, 1), msg(3, 2)]);
    expect(flow.map((f) => f.groupStart)).toEqual([true, false, false]);
  });

  it("换发送者即起新组", () => {
    const flow = buildGroupMessageFlow([
      msg(1, 0, { botId: "b1" }),
      msg(2, 1, { botId: "b2" }),
      msg(3, 2, { botId: "b1" }),
      msg(4, 3, { sender: "user", botId: null })
    ]);
    expect(flow.map((f) => f.groupStart)).toEqual([true, true, true, true]);
  });

  it("用户连续发言同组但不合并不暴露头像逻辑（保持各自成组渲染）", () => {
    const flow = buildGroupMessageFlow([
      msg(1, 0, { sender: "user", botId: null }),
      msg(2, 1, { sender: "user", botId: null })
    ]);
    expect(flow.map((f) => f.groupStart)).toEqual([true, true]);
  });

  it("系统/进度/结果/任务板/审批都是独立卡片，不参与合并也不被后续消息合并", () => {
    const flow = buildGroupMessageFlow([
      msg(1, 0),
      msg(2, 1, { sender: "system", kind: "system" }),
      msg(3, 2),
      msg(4, 3, { kind: "progress" }),
      msg(5, 4),
      msg(6, 5, { kind: "result" })
    ]);
    expect(flow.map((f) => f.groupStart)).toEqual([true, true, true, true, true, true]);
  });

  it("没有任何消息时不产生分隔", () => {
    expect(buildGroupMessageFlow([])).toEqual([]);
  });

  it("时间分隔文案区分今天 / 昨天 / 当年 / 跨年", () => {
    const now = new Date(2025, 5, 10, 15, 30, 0).getTime();
    const today = new Date(2025, 5, 10, 9, 5, 0).getTime();
    const yesterday = new Date(2025, 5, 9, 23, 59, 0).getTime();
    const earlier = new Date(2025, 2, 3, 8, 7, 0).getTime();
    const lastYear = new Date(2024, 11, 31, 22, 0, 0).getTime();
    expect(formatGroupTimeDivider(today, now)).toBe("09:05");
    expect(formatGroupTimeDivider(yesterday, now)).toBe("昨天 23:59");
    expect(formatGroupTimeDivider(earlier, now)).toBe("3月3日 08:07");
    expect(formatGroupTimeDivider(lastYear, now)).toBe("2024年12月31日 22:00");
  });
});
