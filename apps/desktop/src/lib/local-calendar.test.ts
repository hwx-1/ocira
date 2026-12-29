import { describe, expect, it } from "vitest";
import { calendarDay, calendarGrid, localMinute, moveDay, moveMonth } from "./local-calendar";

describe("local calendar", () => {
  it("starts each six-week grid on Monday, including across years", () => {
    const days = calendarGrid(new Date(2026, 11, 31));
    expect(days).toHaveLength(42);
    expect(calendarDay(days[0])).toBe("2026-11-30");
    expect(calendarDay(days[41])).toBe("2027-01-10");
    expect(calendarDay(moveDay(days[0], -1))).toBe("2026-11-29");
    expect(new Set(days.map(calendarDay)).size).toBe(42);
  });
  it("clamps the selected day over leap and non-leap Februaries", () => {
    expect(calendarDay(moveMonth(new Date(2024, 0, 31), 1))).toBe("2024-02-29");
    expect(calendarDay(moveMonth(new Date(2024, 1, 29), -12))).toBe("2023-02-28");
  });
  it("keeps a local timestamp, rejects invalid times and rollover days", () => {
    expect(localMinute("2026-12-30", "0", "3")).toBe("2026-12-30T00:03");
    expect(localMinute("2026-02-29", "12", "00")).toBeNull();
    expect(localMinute("2026-12-30", "24", "00")).toBeNull();
    expect(localMinute("2026-12-30", "02", "60")).toBeNull();
    expect(localMinute("2026-12-30", "", "02")).toBeNull();
  });
});
