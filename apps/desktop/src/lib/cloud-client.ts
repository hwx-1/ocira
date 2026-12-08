/**
 * 云账户客户端：桌面端持用户会话直连 cloud-relay 计费 API（额度 / 账单 / 兑换码）。
 * Tauri 壳内走 plugin-http（绕过 WebView CORS）；mock.html 预览走演示数据；纯 web 开发走 fetch。
 * 会话双 Token 存 localStorage，accessToken 临期自动 refresh。
 */
import type { BillingOverview, BillingRedeemResult, CloudSession } from "@myagent/protocol-sdk";

const SESSION_KEY = "myagent.cloud.session";
const CACHE_KEY = "myagent.cloud.overview";

export const DEVICE_NAME = "Mac 桌面端";

export interface CloudOverviewCache {
  planName: string;
  balance: number;
  ts: number;
}

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
export const isMockPreview = typeof window !== "undefined" && window.location.pathname.includes("mock.html");

export function loadCloudSession(): CloudSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const session = JSON.parse(raw) as CloudSession;
    if (!session.accessToken || session.refreshExpiresAt <= Date.now()) return null;
    return session;
  } catch {
    return null;
  }
}

export function saveCloudSession(session: CloudSession) {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    /* noop */
  }
}

export function clearCloudSession() {
  try {
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(CACHE_KEY);
  } catch {
    /* noop */
  }
}

export function loadOverviewCache(): CloudOverviewCache | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? (JSON.parse(raw) as CloudOverviewCache) : null;
  } catch {
    return null;
  }
}

export function saveOverviewCache(overview: BillingOverview) {
  try {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ planName: overview.plan.name, balance: overview.balance, ts: Date.now() } satisfies CloudOverviewCache)
    );
  } catch {
    /* noop */
  }
}

export function notifyCloudChanged() {
  window.dispatchEvent(new CustomEvent("myagent:cloud-changed"));
}

async function httpFetch(url: string, init: RequestInit): Promise<Response> {
  if (isTauri) {
    const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
    return tauriFetch(url, init);
  }
  return window.fetch(url, init);
}

async function request<T>(base: string, path: string, opts: { method?: string; body?: unknown; token?: string }): Promise<T> {
  const res = await httpFetch(base.replace(/\/+$/, "") + path, {
    method: opts.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {})
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    const message = json?.error?.message ?? json?.message ?? `云端请求失败（HTTP ${res.status}）`;
    throw new Error(String(message));
  }
  return json as T;
}

// ---------- mock 预览演示数据 ----------

const demoSession: CloudSession = {
  accessToken: "demo-access-token",
  refreshToken: "demo-refresh-token",
  accessExpiresAt: Date.now() + 3600_000,
  refreshExpiresAt: Date.now() + 30 * 86400_000,
  user: { id: "u_demo", email: "demo@myagent.dev", emailVerified: true, displayName: "演示用户", createdAt: Date.now() - 90 * 86400_000 }
};

const demoOverview: BillingOverview = {
  plan: {
    id: "pro",
    name: "专业版",
    priceCents: 4900,
    currency: "CNY",
    periodDays: 30,
    periodCredits: 2_000_000,
    features: ["每 30 天发放 200 万算力点", "旗舰模型全量开放", "3 台桌面设备接入"],
    highlight: true
  },
  planExpiresAt: Date.now() + 21 * 86400_000,
  balance: 1_286_400,
  periodStartedAt: Date.now() - 9 * 86400_000,
  usage30d: { requests: 342, inputTokens: 1_842_000, outputTokens: 486_000, credits: 713_600 },
  pricing: [
    { modelId: "glm-4-flash", displayName: "GLM-4-Flash", inputPer1k: 0, outputPer1k: 0, free: true },
    { modelId: "claude-sonnet", displayName: "Claude Sonnet", inputPer1k: 12, outputPer1k: 60, free: false }
  ]
};

// ---------- 对外 API ----------

export async function cloudLogin(base: string, email: string, password: string, deviceName: string): Promise<CloudSession> {
  if (isMockPreview) {
    if (!email.trim() || !password) throw new Error("请输入邮箱与密码");
    const session = { ...demoSession, user: { ...demoSession.user, email: email.trim() } };
    saveCloudSession(session);
    return session;
  }
  const session = await request<CloudSession>(base, "/v1/auth/login", { method: "POST", body: { email, password, deviceName } });
  saveCloudSession(session);
  return session;
}

async function freshToken(base: string, session: CloudSession): Promise<string> {
  if (session.accessExpiresAt > Date.now() + 60_000) return session.accessToken;
  if (isMockPreview) return session.accessToken;
  const next = await request<CloudSession>(base, "/v1/auth/refresh", { method: "POST", body: { refreshToken: session.refreshToken } });
  saveCloudSession(next);
  return next.accessToken;
}

/** 取有效 accessToken：临期自动静默续期；无会话时抛错由调用方引导登录 */
export async function ensureCloudAccessToken(base: string): Promise<string> {
  const session = loadCloudSession();
  if (!session) throw new Error("尚未登录云端账号");
  return freshToken(base, session);
}

export async function cloudOverview(base: string, session: CloudSession): Promise<BillingOverview> {
  if (isMockPreview) return demoOverview;
  const token = await freshToken(base, session);
  const overview = await request<BillingOverview>(base, "/v1/billing/overview", { token });
  saveOverviewCache(overview);
  return overview;
}

export async function cloudRedeem(base: string, session: CloudSession, code: string): Promise<BillingRedeemResult> {
  if (isMockPreview) {
    if (code.trim().length < 6) throw new Error("兑换码至少 6 位");
    demoOverview.balance += 500_000;
    return { kind: "credits", planId: null, credits: 500_000, balance: demoOverview.balance, planExpiresAt: demoOverview.planExpiresAt };
  }
  const token = await freshToken(base, session);
  return request<BillingRedeemResult>(base, "/v1/billing/redeem", { method: "POST", body: { code }, token });
}

export async function cloudLogout(base: string, session: CloudSession): Promise<void> {
  if (!isMockPreview) {
    await request(base, "/v1/auth/logout", { method: "POST", body: { refreshToken: session.refreshToken } }).catch(() => undefined);
  }
  clearCloudSession();
}

// ---------- 浏览器授权（Codex 式：relay 中介 + 桌面轮询） ----------

export interface OAuthProviderInfo {
  id: "github" | "google";
  configured: boolean;
}

export async function fetchOAuthProviders(base: string): Promise<OAuthProviderInfo[]> {
  if (isMockPreview) return [{ id: "github", configured: true }, { id: "google", configured: false }];
  const json = await request<{ providers: OAuthProviderInfo[] }>(base, "/v1/auth/oauth/providers", {});
  return json.providers ?? [];
}

export interface DesktopFlowStart {
  flowId: string;
  authUrl: string;
}

export async function startDesktopOAuth(base: string, provider: string): Promise<DesktopFlowStart> {
  if (isMockPreview) {
    mockFlowStartedAt = Date.now();
    return { flowId: "mock-desktop-flow-0001", authUrl: "https://github.com/login/oauth/authorize?demo=ocira" };
  }
  return request<DesktopFlowStart>(base, "/v1/auth/oauth/desktop-start", { method: "POST", body: { provider } });
}

export interface DesktopFlowPoll {
  status: "pending" | "success" | "expired";
  session?: CloudSession;
}

let mockFlowStartedAt = 0;

export async function pollDesktopOAuth(base: string, flowId: string): Promise<DesktopFlowPoll> {
  if (isMockPreview) {
    // 演示：1.5s 后模拟浏览器授权完成
    if (Date.now() - mockFlowStartedAt < 1500) return { status: "pending" };
    return { status: "success", session: demoSession };
  }
  return request<DesktopFlowPoll>(base, `/v1/auth/oauth/desktop-poll?flow_id=${encodeURIComponent(flowId)}`, {});
}

export async function cancelDesktopOAuth(base: string, flowId: string): Promise<void> {
  if (isMockPreview) return;
  await request(base, "/v1/auth/oauth/desktop-cancel", { method: "POST", body: { flowId } }).catch(() => undefined);
}

/** 唤起系统默认浏览器完成授权；Tauri 走 shell open，web 走新标签 */
export async function openExternal(url: string): Promise<void> {
  if (isTauri) {
    const { open } = await import("@tauri-apps/plugin-shell");
    await open(url);
    return;
  }
  window.open(url, "_blank", "noopener");
}