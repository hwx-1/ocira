/**
 * 云账号客户端：桌面端持用户会话直连 cloud-relay 计费 API（额度 / 账单 / 兑换码）。
 * Tauri 壳内走 plugin-http（绕过 WebView CORS）；mock.html 预览走演示数据；纯 web 开发走 fetch。
 * 会话双 Token 存 localStorage，accessToken 临期自动 refresh。
 */
import { BillingOverviewSchema, BillingRedeemResultSchema, CloudSessionSchema, maskCloudPhone, type BillingOverview, type BillingRedeemResult, type CloudSession } from "@myagent/protocol-sdk";
import { daemonRpc } from "./daemon-rpc";

export class CloudHttpError extends Error {
  constructor(message: string, public readonly code?: number, public readonly status?: number) {
    super(message);
    this.name = "CloudHttpError";
  }
}

const SESSION_KEY = "myagent.cloud.session";
const CACHE_KEY = "myagent.cloud.overview";

export interface CloudOverviewCache {
  planName: string;
  balance: number;
  ts: number;
}

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
export const isMockPreview = typeof window !== "undefined" && window.location.pathname.includes("mock.html");
export const cloudRequiresEngine = isTauri && !isMockPreview;
const normalizeBase = (base: string) => base.trim().replace(/\/+$/, "");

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

async function request<T>(base: string, path: string, opts: { method?: string; body?: unknown; token?: string; timeoutMs?: number }): Promise<T> {
  const res = await httpFetch(normalizeBase(base) + path, {
    signal: AbortSignal.timeout(Math.min(opts.timeoutMs ?? 25_000, 25_000)),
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
    const code = typeof json?.error?.code === "number" ? json.error.code : undefined;
    throw new CloudHttpError(String(message), code, res.status);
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
    features: ["每 30 天发放 200 万算力点", "旗舰模型全量开放", "Web / 桌面端 / 手机端同账号"],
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

const matchesDesktopSession = (session: CloudSession) => {
  const saved = loadCloudSession();
  return saved?.user.id === session.user.id && saved.user.createdAt === session.user.createdAt;
};

export function assertBillingSession(base: string, expected: CloudSession, token: {
  accessToken?: string | null;
  status?: { linked?: boolean; userId?: string; cloudUrl?: string };
}): string {
  if (!token.status?.linked || token.status.userId !== expected.user.id ||
      !token.status.cloudUrl || normalizeBase(token.status.cloudUrl) !== normalizeBase(base)) {
    throw new Error("本机引擎的云账号或中继尚未同步，请稍后重试");
  }
  if (!token.accessToken) throw new Error("暂时无法获取云账号凭证，请检查网络后重试");
  return token.accessToken;
}

async function freshToken(base: string, session: CloudSession): Promise<string> {
  if (isMockPreview) return session.accessToken;
  if (!matchesDesktopSession(session)) throw new Error("云账号已切换，请刷新后重试");
  if (isTauri) {
    // 发放和续期统一由本机引擎处理，且不把任意其他账号/中继的凭证送给当前页面。
    const result = await daemonRpc
      .request<{ accessToken?: string | null; status?: { linked?: boolean; userId?: string; cloudUrl?: string } }>("cloud.token")
      .catch(() => { throw new Error("无法从本机引擎获取云账号凭证，请重新连接后重试"); });
    if (!matchesDesktopSession(session)) throw new Error("云账号已切换，请刷新后重试");
    // 短暂的刷新失败（仍 linked）不是退出登录。只有引擎确认已解除关联才提示重新登录。
    if (!result?.status?.linked) throw new Error("本机引擎的云账号未连接，请重新登录或刷新");
    return assertBillingSession(base, session, result);
  }
  if (session.accessExpiresAt > Date.now() + 60_000) return session.accessToken;
  const next = CloudSessionSchema.parse(await request<CloudSession>(base, "/v1/auth/refresh", {
    method: "POST", body: { refreshToken: session.refreshToken }
  }));
  if (!matchesDesktopSession(session) || next.user.id !== session.user.id) throw new Error("云账号已切换，请刷新后重试");
  saveCloudSession(next);
  return next.accessToken;
}

export async function cloudOverview(base: string, session: CloudSession): Promise<BillingOverview> {
  if (isMockPreview) return demoOverview;
  const token = await freshToken(base, session);
  const overview = BillingOverviewSchema.parse(await request<BillingOverview>(base, "/v1/billing/overview", { token }));
  // Settings display is scoped to the initiating account. Do not create an unscoped cache.
  return overview;
}

export async function cloudRedeem(base: string, session: CloudSession, code: string): Promise<BillingRedeemResult> {
  if (isMockPreview) {
    if (code.trim().length < 6) throw new Error("兑换码至少 6 位");
    demoOverview.balance += 500_000;
    return { kind: "credits", planId: null, credits: 500_000, balance: demoOverview.balance, planExpiresAt: demoOverview.planExpiresAt };
  }
  const token = await freshToken(base, session);
  return BillingRedeemResultSchema.parse(await request<BillingRedeemResult>(base, "/v1/billing/redeem", {
    method: "POST", body: { code }, token
  }));
}

export async function cloudLogout(base: string, session: CloudSession): Promise<void> {
  if (!isMockPreview) {
    await request(base, "/v1/auth/logout", { method: "POST", body: { refreshToken: session.refreshToken } }).catch(() => undefined);
  }
  clearCloudSession();
}

// ---------- 邮箱 / 手机号验证码免密登录（未注册自动建号） ----------

export async function sendEmailLoginCode(base: string, email: string): Promise<void> {
  if (isMockPreview) return;
  await request<{ sent: boolean }>(base, "/v1/auth/email-code/send", {
    method: "POST",
    body: { email: email.trim().toLowerCase() }
  });
}

export async function loginWithEmailCode(
  base: string,
  email: string,
  code: string,
  deviceName = "Ocira 桌面端"
): Promise<CloudSession> {
  if (isMockPreview) {
    return {
      ...demoSession,
      user: { ...demoSession.user, email: email.trim().toLowerCase(), displayName: email.trim().split("@")[0] || "演示用户" }
    };
  }
  const raw = await request<CloudSession>(base, "/v1/auth/email-code/login", {
    method: "POST",
    body: { email: email.trim().toLowerCase(), code: code.trim(), deviceName }
  });
  return CloudSessionSchema.parse(raw);
}

export async function sendPhoneLoginCode(base: string, phone: string): Promise<void> {
  if (isMockPreview) return;
  await request<{ sent: boolean }>(base, "/v1/auth/phone-code/send", {
    method: "POST",
    body: { phone: phone.trim() }
  });
}

export async function loginWithPhoneCode(
  base: string,
  phone: string,
  code: string,
  deviceName = "Ocira 桌面端"
): Promise<CloudSession> {
  if (isMockPreview) {
    return {
      ...demoSession,
      user: {
        ...demoSession.user,
        email: "",
        emailVerified: false,
        phone: phone.trim(),
        phoneVerified: true,
        displayName: maskCloudPhone(phone.trim())
      }
    };
  }
  const raw = await request<CloudSession>(base, "/v1/auth/phone-code/login", {
    method: "POST",
    body: { phone: phone.trim(), code: code.trim(), deviceName }
  });
  return CloudSessionSchema.parse(raw);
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
    return {
      flowId: "mock-desktop-flow-0001",
      authUrl: provider === "web" ? "https://app.hwxzi.top/login?desktop_flow=mock-desktop-flow-0001" : "https://github.com/login/oauth/authorize?demo=ocira"
    };
  }
  if (provider === "web") {
    return request<DesktopFlowStart>(base, "/v1/auth/desktop-flow/start", { method: "POST", body: {} });
  }
  return request<DesktopFlowStart>(base, "/v1/auth/oauth/desktop-start", { method: "POST", body: { provider } });
}

export interface DesktopFlowPoll {
  status: "pending" | "success" | "expired";
  session?: CloudSession;
}

let mockFlowStartedAt = 0;

export async function pollDesktopOAuth(base: string, flowId: string, timeoutMs?: number): Promise<DesktopFlowPoll> {
  if (isMockPreview) {
    // 演示：1.5s 后模拟浏览器授权完成
    if (Date.now() - mockFlowStartedAt < 1500) return { status: "pending" };
    return { status: "success", session: demoSession };
  }
  return request<DesktopFlowPoll>(base, `/v1/auth/oauth/desktop-poll?flow_id=${encodeURIComponent(flowId)}`, { timeoutMs });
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