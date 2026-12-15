import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_ENGINE_SETTINGS, type BillingOverview, type CloudSession } from "@myagent/protocol-sdk";
import { AccountRequestScope, nextGrantAt } from "./account-data";
import { AccountSection } from "./AccountSection";
import { BillingSection } from "./BillingSection";
import { ConnectionSection } from "./ConnectionSection";
import { ProfileSection } from "./ProfileSection";
import { UsageSection } from "./UsageSection";
import { SettingsProvider, type SettingsContextValue } from "../context";
import { assertBillingSession } from "../../../lib/cloud-client";

vi.mock("./ReplyTimingSummary", () => ({ ReplyTimingSummary: () => null }));

const session: CloudSession = {
  user: { id: "a", email: "test@example.test", displayName: "Fixture", emailVerified: true, createdAt: 1 },
  accessToken: "not-a-real-token", refreshToken: "not-a-real-refresh", accessExpiresAt: 1e12, refreshExpiresAt: 1e12
};

const relay = "https://relay.example.test";
const status = { linked: true, cloudUrl: relay, userId: "a" };

const plan = { id: "plan", name: "Fixture plan", priceCents: 0, currency: "CNY", periodDays: 30, periodCredits: 1000, features: [] };
const day = 86_400_000;
const overview: BillingOverview = {
  plan, planExpiresAt: null, balance: 1000, periodStartedAt: day,
  usage30d: { requests: 10, inputTokens: 3333, outputTokens: 3333, credits: 1200 }, pricing: []
};

function render(section: React.ReactNode, changes: Partial<SettingsContextValue> = {}) {
  const noop = vi.fn();
  const value = {
    prefs: { nickname: "", cloudRelayUrl: relay }, session: null, connected: false, overview: null,
    daemon: { settings: DEFAULT_ENGINE_SETTINGS }, onLogout: noop, onOpenWeb: noop, onManageModels: noop,
    onNavigate: noop, onRefreshLocal: noop, updatePrefs: noop, ...changes
  } as SettingsContextValue;
  return renderToStaticMarkup(<SettingsProvider value={value}>{section}</SettingsProvider>);
}

describe("account and local usage lifecycle", () => {
  it("accepts only the latest read and invalidates previous scope when disconnected", () => {
    const active = new AccountRequestScope("7-days");
    const stale = active.ticket();
    const latest = active.ticket();
    expect(stale()).toBe(false);
    expect(latest()).toBe(true);
    active.invalidate();
    const next = new AccountRequestScope("30-days");
    expect(latest()).toBe(false);
    expect(next.ticket()()).toBe(true);
  });

  it("never sends an unrelated account or relay token", () => {
    expect(assertBillingSession(relay + "/", session, { accessToken: "ok", status })).toBe("ok");
    expect(() => assertBillingSession(relay, session, { accessToken: "secret", status: { ...status, userId: "b" } })).toThrow();
    expect(() => assertBillingSession("https://other.example.test", session, { accessToken: "secret", status })).toThrow();
    expect(() => assertBillingSession(relay, session, { accessToken: null, status })).toThrow(/暂时/);
  });

  it("does not claim a future grant when the plan expires first or has no grant", () => {
    expect(nextGrantAt(overview)).toBe(31 * day);
    expect(nextGrantAt({ ...overview, planExpiresAt: 31 * day })).toBeNull();
    expect(nextGrantAt({ ...overview, plan: { ...plan, periodCredits: 0 } })).toBeNull();
    expect(nextGrantAt({ ...overview, periodStartedAt: NaN })).toBeNull();
  });

  it("shows distinct signed-out and offline states, with no redeem or pair actions in unsigned states", () => {
    const account = render(<AccountSection />);
    expect(account).toContain("未登录");
    expect(account).not.toContain("确认退出登录");
    expect(render(<AccountSection />, { session })).toContain("test@example.test");
    const billing = render(<BillingSection />);
    expect(billing).toContain("登录云账号后可查看余额");
    expect(billing).not.toContain("<input");
    expect(render(<UsageSection />)).toContain("引擎");
    expect(render(<ProfileSection />)).toContain("引擎");
    const connection = render(<ConnectionSection />);
    expect(connection).toContain("引擎");
    expect(connection).not.toContain("还没有已配对设备");
    expect(connection).toContain("disabled=");
  });
});
