import {
  CLOUD_ERRORS,
  type BillingLedgerRow,
  type BillingOrder,
  type BillingOverview,
  type BillingPlan,
  type BillingRedeemResult,
  type BillingUsageRow,
  type CloudSession,
  type CloudUserProfile
} from "@myagent/protocol-sdk";
import { webConfig } from "./app-config";
import { clearCloudSession, loadCloudSession, notifyCloudSessionChanged, saveCloudSession } from "./cloud-session";

/** 云端账号 REST 客户端：统一错误体 { error: { code, message } } */

export class CloudApiError extends Error {
  constructor(public code: number, message: string) {
    super(message);
    this.name = "CloudApiError";
  }
}

async function request<T>(path: string, options: { method?: string; body?: unknown; token?: string } = {}): Promise<T> {
  const res = await fetch(`${webConfig.cloudApiUrl}${path}`, {
    method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
    headers: {
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {})
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { code: number; message: string } };
  if (!res.ok || data.error) {
    throw new CloudApiError(data.error?.code ?? -32603, data.error?.message ?? `请求失败（${res.status}）`);
  }
  return data;
}

export const cloudApi = {
  /** 邮箱验证码免密登录：发送验证码（60s 限频） */
  sendEmailCode: (email: string) => request<{ sent: boolean }>("/v1/auth/email-code/send", { body: { email } }),

  /** 邮箱验证码免密登录：核验即登录，未注册邮箱自动创建账号 */
  loginWithEmailCode: (email: string, code: string, deviceName?: string) =>
    request<CloudSession>("/v1/auth/email-code/login", { body: { email, code, deviceName } }),

  refresh: (refreshToken: string) => request<CloudSession>("/v1/auth/refresh", { body: { refreshToken } }),

  logout: (refreshToken: string) => request<{ revoked: boolean }>("/v1/auth/logout", { body: { refreshToken } }),

  exchangeOAuth: (otc: string, deviceName?: string) =>
    request<CloudSession>("/v1/auth/oauth/exchange", { body: { otc, deviceName } }),

  oauthProviders: () =>
    request<{ providers: { id: "github" | "google"; configured: boolean }[] }>("/v1/auth/oauth/providers"),

  me: (token: string) => request<CloudUserProfile>("/v1/auth/me", { token }),

  // ---------- 商业化计费 ----------

  billingPlans: () => request<{ plans: BillingPlan[] }>("/v1/billing/plans"),

  billingOverview: (token: string) => request<BillingOverview>("/v1/billing/overview", { token }),

  billingUsage: (token: string, limit = 50) => request<{ usage: BillingUsageRow[] }>(`/v1/billing/usage?limit=${limit}`, { token }),

  billingLedger: (token: string, limit = 30) => request<{ ledger: BillingLedgerRow[] }>(`/v1/billing/ledger?limit=${limit}`, { token }),

  billingRedeem: (token: string, code: string) => request<BillingRedeemResult>("/v1/billing/redeem", { body: { code }, token }),

  billingOrders: (token: string) => request<{ orders: BillingOrder[] }>("/v1/billing/orders", { token })
};

let refreshInFlight: { refreshToken: string; promise: Promise<string> } | null = null;

/** 取有效 accessToken：临期（<60s）自动用 refreshToken 静默续期；并发调用共享一次旋转。 */
export async function ensureAccessToken(): Promise<string> {
  const session = loadCloudSession();
  if (!session) throw new CloudApiError(-33006, "尚未登录云端账号");
  if (session.accessExpiresAt - 60_000 > Date.now()) return session.accessToken;
  if (refreshInFlight?.refreshToken === session.refreshToken) return refreshInFlight.promise;

  const promise = cloudApi.refresh(session.refreshToken).then((next) => {
    saveCloudSession(next);
    return next.accessToken;
  });
  refreshInFlight = { refreshToken: session.refreshToken, promise };

  try {
    return await promise;
  } catch (err) {
    // 网络错误、限流或服务端故障不代表凭证失效；只有明确的 refresh token 错误才清除会话。
    if (err instanceof CloudApiError && err.code === CLOUD_ERRORS.INVALID_REFRESH_TOKEN) {
      clearCloudSession();
      notifyCloudSessionChanged(); // 会话彻底失效：工作台回到访客态并提示重新登录
    }
    throw err;
  } finally {
    if (refreshInFlight?.promise === promise) refreshInFlight = null;
  }
}

/** OAuth 入口：整页跳转到云服务的 start 端点（由云服务 302 到 GitHub / Google） */
export function startOAuth(provider: "github" | "google") {
  window.location.href = `${webConfig.cloudApiUrl}/v1/auth/oauth/${provider}/start`;
}