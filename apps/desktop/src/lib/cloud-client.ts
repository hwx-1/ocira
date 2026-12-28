/** Desktop OAuth and code login hand off the issued pair exactly once.
 * Subsequent account-bound requests use narrow local IPC operations. */
import { createContext } from "react";
import { BillingOverviewSchema, BillingRedeemResultSchema, CloudSessionSchema, maskCloudPhone, type BillingOverview, type BillingRedeemResult, type CloudSession,
  type DesktopCloudAccount, type DesktopCloudReply, type DesktopBillingQuery } from "@myagent/protocol-sdk";
import { daemonRpc } from "./daemon-rpc";

export class CloudHttpError extends Error {
  constructor(message: string, public readonly code?: number, public readonly status?: number) {
    super(message);
    this.name = "CloudHttpError";
  }
}

export const CloudAccountContext = createContext<DesktopCloudAccount | null>(null);

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
export const isMockPreview = typeof window !== "undefined" && window.location.pathname.includes("mock.html");
export const cloudRequiresEngine = !isMockPreview;
const normalizeBase = (base: string) => base.trim().replace(/\/+$/, "");

/** Remove legacy browser credentials only after the engine answered. */
export function forgetLegacyCloudCache() {
  try {
    localStorage.removeItem("myagent.cloud.session");
    localStorage.removeItem("myagent.cloud.overview");
  } catch { /* storage disabled */ }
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

async function request<T>(base: string, path: string, opts: { method?: string; body?: unknown; timeoutMs?: number }): Promise<T> {
  const res = await httpFetch(normalizeBase(base) + path, {
    signal: AbortSignal.timeout(Math.min(opts.timeoutMs ?? 25_000, 25_000)),
    method: opts.method ?? "GET",
    headers: { "Content-Type": "application/json" },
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

export function billingScope(base: string, session: DesktopCloudAccount) {
  if (!session.sessionId || !session.user.id || normalizeBase(session.cloudUrl) !== normalizeBase(base)) {
    throw new Error("云账号或中继已切换，请重新登录后再试");
  }
  return { accountId: session.user.id, cloudUrl: session.cloudUrl, sessionId: session.sessionId };
}

async function billing(query: DesktopBillingQuery) {
  const result = await daemonRpc.request<DesktopCloudReply<unknown>>("cloud.billing", query);
  if (!result.ok) throw new CloudHttpError(result.error, undefined, result.status);
  return result.data;
}

export async function cloudOverview(base: string, session: DesktopCloudAccount): Promise<BillingOverview> {
  if (isMockPreview) return demoOverview;
  return BillingOverviewSchema.parse(await billing({ kind: "overview", ...billingScope(base, session) }));
}

export async function cloudRedeem(base: string, session: DesktopCloudAccount, code: string): Promise<BillingRedeemResult> {
  if (isMockPreview) {
    if (code.trim().length < 6) throw new Error("兑换码至少 6 位");
    demoOverview.balance += 500_000;
    return { kind: "credits", planId: null, credits: 500_000, balance: demoOverview.balance, planExpiresAt: demoOverview.planExpiresAt };
  }
  return BillingRedeemResultSchema.parse(await billing({ kind: "redeem", code, ...billingScope(base, session) }));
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