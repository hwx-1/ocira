import {
  CLOUD_ERRORS,
  type BillingLedgerRow,
  type BillingOrder,
  type BillingOverview,
  type BillingPlan,
  type BillingRedeemResult,
  type BillingUsageRow,
  type CloudConversationSummary,
  type CloudHistoryMessage,
  type CloudSession,
  type CloudTaskDetail,
  type CloudTaskEventPage,
  type CloudTaskSummary,
  type CloudUserProfile,
  type CloudFallbackTaskInput,
  type CloudFallbackTaskResult,
  type DistributedTaskEnqueueInput,
  type DistributedTaskView,
  type EnqueueOfflineCommandInput,
  type OfflineCommandView,
  type RemoteHost
} from "@myagent/protocol-sdk";
import { webConfig } from "./app-config";
import { clearCloudSession, loadCloudSession, notifyCloudSessionChanged, saveCloudSession } from "./cloud-session";

/** 云端账号 REST 客户端：统一错误体 { error: { code, message } } */

export class CloudApiError extends Error {
  constructor(
    public code: number,
    message: string,
    /** HTTP 状态；本地会话缺失等非 HTTP 错误为 0。 */
    public status = 0
  ) {
    super(message);
    this.name = "CloudApiError";
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  token?: string;
  signal?: AbortSignal;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const res = await fetch(`${webConfig.cloudApiUrl}${path}`, {
    method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
    headers: {
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {})
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { code: number; message: string } };
  if (!res.ok || data.error) {
    throw new CloudApiError(
      data.error?.code ?? -32603,
      data.error?.message ?? `请求失败（${res.status}）`,
      res.status
    );
  }
  return data;
}

export interface CloudMemoryPreferences {
  memoryEnabled: boolean;
  memoryAutoGenerate: boolean;
  memoryRevision: string;
}
export interface CloudMemoryView extends CloudMemoryPreferences {
  memories: { id: string; content: string; createdAt: number }[];
}

// Never let stale settings act on a different account (including another tab).
async function memoryRequest<T>(owner: string, path: string, options: Omit<RequestOptions, "token"> = {}) {
  const assertOwner = () => {
    if (!owner || loadCloudSession()?.user.id !== owner) throw new CloudApiError(-33006, "登录状态已变化");
  };
  assertOwner();
  const token = await ensureAccessToken();
  assertOwner();
  const result = await request<T>(path, { ...options, token });
  assertOwner();
  return result;
}

export const cloudApi = {
  memoryView: (owner: string) => memoryRequest<CloudMemoryView>(owner, "/v1/chat/memories"),
  updateMemory: (owner: string, preferences: CloudMemoryPreferences) =>
    memoryRequest<CloudMemoryPreferences>(owner, "/v1/chat/prefs", { method: "PATCH", body: preferences }),
  deleteMemory: (owner: string, id: string) =>
    memoryRequest<{deleted: true}>(owner, "/v1/chat/memories/" + encodeURIComponent(id), { method: "DELETE" }),
  clearMemories: (owner: string) =>
    memoryRequest<{cleared: true}>(owner, "/v1/chat/memories", { method: "DELETE" }),

  /** 邮箱验证码免密登录：发送验证码（60s 限频） */
  sendEmailCode: (email: string) => request<{ sent: boolean }>("/v1/auth/email-code/send", { body: { email } }),

  /** 邮箱验证码免密登录：核验即登录，未注册邮箱自动创建账号 */
  loginWithEmailCode: (email: string, code: string, deviceName?: string) =>
    request<CloudSession>("/v1/auth/email-code/login", { body: { email, code, deviceName } }),

  /** 手机号短信验证码免密登录：发送 6 位验证码（60s 限频） */
  sendPhoneCode: (phone: string) => request<{ sent: boolean }>("/v1/auth/phone-code/send", { body: { phone } }),

  /** 手机号短信验证码免密登录：核验即登录，未注册手机号自动创建账号 */
  loginWithPhoneCode: (phone: string, code: string, deviceName?: string) =>
    request<CloudSession>("/v1/auth/phone-code/login", { body: { phone, code, deviceName } }),

  /** 完成桌面端浏览器统一授权：将当前已验证账号签发独立桌面端会话并交付指定 flowId */
  completeDesktopFlow: async (flowId: string, token?: string) => {
    const accessToken = token ?? (await ensureAccessToken());
    return request<{ completed: boolean }>("/v1/auth/desktop-flow/complete", {
      method: "POST",
      body: { flowId },
      token: accessToken
    });
  },

  refresh: (refreshToken: string) => request<CloudSession>("/v1/auth/refresh", { body: { refreshToken } }),

  logout: (refreshToken: string) => request<{ revoked: boolean }>("/v1/auth/logout", { body: { refreshToken } }),

  exchangeOAuth: (otc: string, deviceName?: string) =>
    request<CloudSession>("/v1/auth/oauth/exchange", { body: { otc, deviceName } }),

  oauthProviders: () =>
    request<{ providers: { id: "github" | "google"; configured: boolean }[] }>("/v1/auth/oauth/providers"),

  me: (token: string) => request<CloudUserProfile>("/v1/auth/me", { token }),

  /** 云端资料更新：昵称或头像附件 */
  updateMyProfile: (patch: { displayName: string } | { avatarAttachmentId: string | null }) =>
    requestAuth<CloudUserProfile>("/v1/auth/me", { method: "PATCH", body: patch }),

  /** 头像上传：base64/dataURL → 私有对象存储，返回附件元数据（不含对象键）。 */
  uploadAvatar: (input: { name?: string; mimeType?: string; data: string }) =>
    requestAuth<{ id: string; name: string; mimeType: string; size: number; createdAt: number }>(
      "/v1/attachments/upload",
      { method: "POST", body: { kind: "avatar", ...input } }
    ),

  // ---------- 云端对话历史 ----------

  historyConversations: (
    options: { limit?: number; archived?: boolean; cursor?: string | null; signal?: AbortSignal } = {}
  ) => {
    const query = new URLSearchParams({ limit: String(options.limit ?? 50) });
    if (options.archived) query.set("archived", "true");
    if (options.cursor) query.set("cursor", options.cursor);
    return requestAuth<{ conversations: CloudConversationSummary[]; hasMore: boolean; nextCursor: string | null }>(
      `/v1/history/conversations?${query.toString()}`,
      { signal: options.signal }
    );
  },

  historyMessages: (
    conversationId: string,
    options: { limit?: number; before?: string | null; signal?: AbortSignal } = {}
  ) => {
    const query = new URLSearchParams({ limit: String(options.limit ?? 100) });
    if (options.before) query.set("before", options.before);
    return requestAuth<{ historyRevision?: number; messages: CloudHistoryMessage[]; hasMore: boolean; nextCursor: string | null }>(
      `/v1/history/conversations/${encodeURIComponent(conversationId)}/messages?${query.toString()}`,
      { signal: options.signal }
    );
  },

  renameConversation: (conversationId: string, title: string) =>
    requestAuth<{ updated: true }>(`/v1/history/conversations/${encodeURIComponent(conversationId)}`, {
      method: "PATCH",
      body: { title }
    }),

  archiveConversation: (conversationId: string, archived: boolean) =>
    requestAuth<{ updated: true }>(`/v1/history/conversations/${encodeURIComponent(conversationId)}`, {
      method: "PATCH",
      body: { archived }
    }),

  deleteConversation: (conversationId: string) =>
    requestAuth<{ deleted: true }>(`/v1/history/conversations/${encodeURIComponent(conversationId)}`, {
      method: "DELETE"
    }),

  // ---------- 云端任务历史（桌面端同步，只读） ----------

  listHistoryTasks: (
    options: { limit?: number; archived?: boolean; cursor?: string | null; deviceId?: string; signal?: AbortSignal } = {}
  ) => {
    const query = new URLSearchParams({ limit: String(options.limit ?? 50) });
    if (options.archived) query.set("archived", "true");
    if (options.deviceId) query.set("deviceId", options.deviceId);
    if (options.cursor) query.set("cursor", options.cursor);
    return requestAuth<{ tasks: CloudTaskSummary[]; hasMore: boolean; nextCursor: string | null }>(
      `/v1/history/tasks?${query.toString()}`,
      { signal: options.signal }
    );
  },

  getHistoryTask: (deviceId: string, taskId: string, options: { signal?: AbortSignal } = {}) =>
    requestAuth<CloudTaskDetail>(
      `/v1/history/tasks/${encodeURIComponent(deviceId)}/${encodeURIComponent(taskId)}`,
      { signal: options.signal }
    ),

  listHistoryTaskEvents: (
    deviceId: string,
    taskId: string,
    options: { limit?: number; beforeSeq?: number | null; sinceSeq?: number | null; signal?: AbortSignal } = {}
  ) => {
    const query = new URLSearchParams({ limit: String(options.limit ?? 200) });
    if (options.beforeSeq != null) query.set("beforeSeq", String(options.beforeSeq));
    if (options.sinceSeq != null) query.set("sinceSeq", String(options.sinceSeq));
    return requestAuth<CloudTaskEventPage>(
      `/v1/history/tasks/${encodeURIComponent(deviceId)}/${encodeURIComponent(taskId)}/events?${query.toString()}`,
      { signal: options.signal }
    );
  },

  // ---------- 商业化计费 ----------

  billingPlans: () => request<{ plans: BillingPlan[] }>("/v1/billing/plans"),

  billingOverview: (token: string) => request<BillingOverview>("/v1/billing/overview", { token }),

  billingUsage: (token: string, limit = 50) => request<{ usage: BillingUsageRow[] }>(`/v1/billing/usage?limit=${limit}`, { token }),

  billingLedger: (token: string, limit = 30) => request<{ ledger: BillingLedgerRow[] }>(`/v1/billing/ledger?limit=${limit}`, { token }),

  billingRedeem: (token: string, code: string) => request<BillingRedeemResult>("/v1/billing/redeem", { body: { code }, token }),

  billingOrders: (token: string) => request<{ orders: BillingOrder[] }>("/v1/billing/orders", { token }),

  // ---------- 离线远控指令邮箱 / 云端回退执行 / 跨宿主分布式队列 ----------

  listRemoteHosts: () => requestAuth<{ hosts: RemoteHost[] }>("/v1/remote/hosts"),

  enqueueOfflineCommand: (input: EnqueueOfflineCommandInput) =>
    requestAuth<{ command: OfflineCommandView; deduplicated: boolean }>("/v1/remote/offline-commands", {
      method: "POST",
      body: input
    }),

  listOfflineCommands: (opts?: { hostId?: string; status?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (opts?.hostId) qs.set("hostId", opts.hostId);
    if (opts?.status) qs.set("status", opts.status);
    if (opts?.limit) qs.set("limit", String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestAuth<{ commands: OfflineCommandView[] }>(`/v1/remote/offline-commands${suffix}`);
  },

  cancelOfflineCommand: (commandId: string) =>
    requestAuth<{ cancelled: boolean; command?: OfflineCommandView }>(
      `/v1/remote/offline-commands/${encodeURIComponent(commandId)}`,
      { method: "DELETE" }
    ),

  runCloudFallbackTask: (input: CloudFallbackTaskInput) =>
    requestAuth<CloudFallbackTaskResult>("/v1/remote/cloud-tasks", {
      method: "POST",
      body: input
    }),

  enqueueDistributedTask: (input: Partial<DistributedTaskEnqueueInput> & { prompt: string }) =>
    requestAuth<{ task: DistributedTaskView; deduplicated: boolean }>("/v1/queue/tasks", {
      method: "POST",
      body: input
    }),

  listDistributedTasks: (opts?: { status?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (opts?.status) qs.set("status", opts.status);
    if (opts?.limit) qs.set("limit", String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestAuth<{ tasks: DistributedTaskView[] }>(`/v1/queue/tasks${suffix}`);
  },

  cancelDistributedTask: (taskId: string) =>
    requestAuth<{ cancelled: boolean; task?: DistributedTaskView }>(
      `/v1/queue/tasks/${encodeURIComponent(taskId)}`,
      { method: "DELETE" }
    )
};

async function requestAuth<T>(path: string, options: Omit<RequestOptions, "token"> = {}): Promise<T> {
  const token = await ensureAccessToken();
  return request<T>(path, { ...options, token });
}

let refreshInFlight: { refreshToken: string; promise: Promise<string> } | null = null;

/** 取有效 accessToken：临期（<60s）自动用 refreshToken 静默续期；并发调用共享一次旋转。 */
export async function ensureAccessToken(): Promise<string> {
  const session = loadCloudSession();
  if (!session) throw new CloudApiError(-33006, "尚未登录云端账号");
  if (session.accessExpiresAt - 60_000 > Date.now()) return session.accessToken;
  if (refreshInFlight?.refreshToken === session.refreshToken) return refreshInFlight.promise;

  const promise = cloudApi.refresh(session.refreshToken).then((next) => {
    if (loadCloudSession()?.refreshToken !== session.refreshToken || next.user.id !== session.user.id) {
      throw new CloudApiError(-33006, "登录状态已变化");
    }
    saveCloudSession(next);
    return next.accessToken;
  });
  refreshInFlight = { refreshToken: session.refreshToken, promise };

  try {
    return await promise;
  } catch (err) {
    // 网络错误、限流或服务端故障不代表凭证失效；只有明确的 refresh token 错误才清除会话。
    if (err instanceof CloudApiError && err.code === CLOUD_ERRORS.INVALID_REFRESH_TOKEN
        && loadCloudSession()?.refreshToken === session.refreshToken) {
      clearCloudSession();
      notifyCloudSessionChanged(); // 会话彻底失效：工作台回到访客态并提示重新登录
    }
    throw err;
  } finally {
    if (refreshInFlight?.promise === promise) refreshInFlight = null;
  }
}

/** OAuth 入口：整页跳转到云服务的 start 端点（由云服务 302 到 GitHub / Google） */
export function startOAuth(provider: "github" | "google", desktopFlowId?: string) {
  const qs = desktopFlowId ? `?desktop_flow=${encodeURIComponent(desktopFlowId)}` : "";
  window.location.href = `${webConfig.cloudApiUrl}/v1/auth/oauth/${provider}/start${qs}`;
}