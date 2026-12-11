import { describe, expect, it } from "vitest";
import { nextRunAt, parseSchedule, scheduleKey, validateTimezone } from "./bot-schedule.js";

const iso = (ms: number) => new Date(ms).toISOString();

describe("Bot cron 调度", () => {
  it("解析预设并计算上海工作日 9 点", () => {
    // 2026-12-10 周四 18:00 上海 = 10:00 UTC；下一次为周五 09:00。
    const after = Date.parse("2026-12-10T10:00:00Z");
    const next = nextRunAt("weekdays", "Asia/Shanghai", after);
    expect(iso(next)).toBe("2026-12-11T01:00:00.000Z");
    expect(scheduleKey(next)).toBe(`schedule:${Math.floor(next / 60_000)}`);
  });

  it("支持列表、范围与步长，并按目标时区而非服务器时区匹配", () => {
    const descriptor = parseSchedule("*/15 9-11 * * 1,3", "UTC");
    expect([...descriptor.fields[0].values]).toEqual([0, 15, 30, 45]);
    expect(() => validateTimezone("Mars/Base")).toThrow(/无效时区/);
    const next = nextRunAt("0 9 * * *", "America/Los_Angeles", Date.parse("2026-12-10T00:00:00Z"));
    expect(new Date(next).getUTCHours()).toBe(17); // PST 09:00
  });

  it("从日中搜索午夜/周一任务时不会因跨日跳步漏跑", () => {
    const afterNoon = Date.parse("2026-12-11T12:00:00Z");
    const monthly = nextRunAt("0 0 1 * *", "UTC", afterNoon);
    expect(new Date(monthly).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    const weekly = nextRunAt("0 0 * * 1", "UTC", afterNoon);
    expect(new Date(weekly).toISOString()).toBe("2026-12-14T00:00:00.000Z");
  });

  it("闰年 2 月 29 日可找到下一次运行", () => {
    const next = nextRunAt("0 0 29 2 *", "UTC", Date.parse("2026-12-11T12:00:00Z"));
    expect(new Date(next).toISOString()).toBe("2028-02-29T00:00:00.000Z");
  });

  it("DST 缺失零点时跳日仍严格前进并找到后续周一", () => {
    const after = Date.parse("2026-09-05T12:00:00Z");
    const next = nextRunAt("0 0 * * 1", "America/Santiago", after);
    expect(Number.isFinite(next)).toBe(true);
    expect(next).toBeGreaterThan(after);
    // 2026-09-06 圣地亚哥零点不存在；下一个周一为 9 月 7 日 00:00（当时 UTC-3）。
    expect(new Date(next).toISOString()).toBe("2026-09-07T03:00:00.000Z");
  });

  it("拒绝非法字段", () => {
    expect(() => parseSchedule("* * * *")).toThrow(/5 段/);
    expect(() => parseSchedule("61 * * * *", "UTC")).toThrow(/分钟/);
    expect(() => nextRunAt("0 9 31 2 *", "UTC", Date.parse("2026-12-10T00:00:00Z"))).toThrow(/8 年/);
  });
});
