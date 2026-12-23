import { describe, expect, it } from "vitest";
import {
  createOtpTicket,
  extractOtpDigits,
  formatOtpTarget,
  normalizeLoginEmail,
  normalizeLoginPhone,
  remainingCooldownSeconds
} from "./login-flow";

describe("desktop login-flow helpers", () => {
  it("normalizes valid emails and rejects invalid addresses", () => {
    expect(normalizeLoginEmail("  User+Tag@Example.COM ")).toBe("user+tag@example.com");
    expect(normalizeLoginEmail("bad@")).toBeNull();
    expect(normalizeLoginEmail("no-domain@host")).toBeNull();
  });

  it("normalizes mainland China and international phone numbers to E.164", () => {
    expect(normalizeLoginPhone("138 0013 8000", "+86")).toBe("+8613800138000");
    expect(normalizeLoginPhone("１３８-００１３-８０００", "+86")).toBe("+8613800138000");
    expect(normalizeLoginPhone("+1 (415) 555-0100", "+86")).toBe("+14155550100");
    expect(normalizeLoginPhone("4155550100", "+1")).toBe("+14155550100");
    expect(normalizeLoginPhone("12345", "+86")).toBeNull();
    expect(normalizeLoginPhone("12800138000", "+86")).toBeNull();
  });

  it("extracts up to 6 numeric OTP digits including fullwidth", () => {
    expect(extractOtpDigits("０１２-３４５")).toBe("012345");
    expect(extractOtpDigits("12 34 56 78")).toBe("123456");
  });

  it("tracks per-channel and per-target cooldown accurately", () => {
    const ticket = createOtpTicket("phone", "+8613800138000", 10_000);
    expect(remainingCooldownSeconds(ticket, "phone", "+8613800138000", 10_000)).toBe(60);
    expect(remainingCooldownSeconds(ticket, "phone", "+8613800138000", 69_999)).toBe(1);
    expect(remainingCooldownSeconds(ticket, "phone", "+8613800138000", 70_000)).toBe(0);
    expect(remainingCooldownSeconds(ticket, "email", "+8613800138000", 10_000)).toBe(0);
    expect(remainingCooldownSeconds(ticket, "phone", "+8613900139000", 10_000)).toBe(0);
  });

  it("formats phone targets for display", () => {
    expect(formatOtpTarget("phone", "+8613800138000")).toBe("+86 138 0013 8000");
    expect(formatOtpTarget("email", "hi@example.com")).toBe("hi@example.com");
  });
});
