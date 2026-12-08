import type {
  BillingLedgerRow,
  BillingOrder,
  BillingOverview,
  BillingPlan,
  BillingRedeemResult,
  BillingUsageRow,
  CloudCreateDeviceInput,
  CloudCreateDeviceResult,
  CloudDevice,
  CloudLoginInput,
  CloudPushSettings,
  CloudRegisterInput,
  CloudSession,
  CloudUserProfile
} from "@myagent/protocol-sdk";
import { webConfig } from "./app-config";
import { clearCloudSession, loadCloudSession, saveCloudSession } from "./cloud-session";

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
  register: (input: CloudRegisterInput) =>
    request<{ email: string; verificationRequired: boolean }>("/v1/auth/register", { body: input }),

  verifyEmail: (email: string, code: string) => request<CloudSession>("/v1/auth/verify-email", { body: { email, code } }),

  resendCode: (email: string) => request<{ sent: boolean }>("/v1/auth/resend-code", { body: { email } }),

  forgotPassword: (email: string) => request<{ sent: boolean }>("/v1/auth/forgot-password", { body: { email } }),

  resetPassword: (email: string, code: string, newPassword: string) =>
    request<{ reset: boolean }>("/v1/auth/reset-password", { body: { email, code, newPassword } }),

  login: (input: CloudLoginInput) => request<CloudSession>("/v1/auth/login", { body: input }),

  refresh: (refreshToken: string) => request<CloudSession>("/v1/auth/refresh", { body: { refreshToken } }),

  logout: (refreshToken: string) => request<{ revoked: boolean }>("/v1/auth/logout", { body: { refreshToken } }),

  exchangeOAuth: (otc: string, deviceName?: string) =>
    request<CloudSession>("/v1/auth/oauth/exchange", { body: { otc, deviceName } }),

  me: (token: string) => request<CloudUserProfile>("/v1/auth/me", { token }),

  listDevices: (token: string) => request<{ devices: CloudDevice[] }>("/v1/devices", { token }),

  createDevice: (token: string, input: CloudCreateDeviceInput) =>
    request<CloudCreateDeviceResult>("/v1/devices", { body: input, token }),

  deleteDevice: (token: string, deviceId: string) =>
    request<{ deleted: boolean }>(`/v1/devices/${deviceId}`, { method: "DELETE", token }),

  getPushSettings: (token: string) => request<CloudPushSettings>("/v1/push", { token }),

  savePushSettings: (token: string, settings: CloudPushSettings) =>
    request<CloudPushSettings>("/v1/push", { method: "PUT", body: settings, token }),

  // ---------- 商业化计费 ----------

  billingPlans: () => request<{ plans: BillingPlan[] }>("/v1/billing/plans"),

  billingOverview: (token: string) => request<BillingOverview>("/v1/billing/overview", { token }),

  billingUsage: (token: string, limit = 50) => request<{ usage: BillingUsageRow[] }>(`/v1/billing/usage?limit=${limit}`, { token }),

  billingLedger: (token: string, limit = 30) => request<{ ledger: BillingLedgerRow[] }>(`/v1/billing/ledger?limit=${limit}`, { token }),

  billingRedeem: (token: string, code: string) => request<BillingRedeemResult>("/v1/billing/redeem", { body: { code }, token }),

  billingOrders: (token: string) => request<{ orders: BillingOrder[] }>("/v1/billing/orders", { token })
};

/** 取有效 accessToken：临期（<60s）自动用 refreshToken 静默续期 */
export async function ensureAccessToken(): Promise<string> {
  const session = loadCloudSession();
  if (!session) throw new CloudApiError(-33006, "尚未登录云端账号");
  if (session.accessExpiresAt - 60_000 > Date.now()) return session.accessToken;
  try {
    const next = await cloudApi.refresh(session.refreshToken);
    saveCloudSession(next);
    return next.accessToken;
  } catch (err) {
    clearCloudSession();
    throw err;
  }
}

/** OAuth 入口：整页跳转到中继的 start 端点（由中继 302 到 GitHub / Google） */
export function startOAuth(provider: "github" | "google") {
  window.location.href = `${webConfig.cloudApiUrl}/v1/auth/oauth/${provider}/start`;
}