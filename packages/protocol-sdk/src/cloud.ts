import { z } from "zod";

/**
 * 云端账号契约（唯一真源）。
 *
 * 身份体系（apps/cloud-relay）：
 * - 注册登录：邮箱验证码免密登录、手机号短信验证码免密登录（未注册自动建号）与 GitHub / Google OAuth；
 *   邮箱 + 密码旧接口仅为兼容历史客户端保留，Web / 桌面端已不再使用；
 * - 凭证：短期 accessToken（JWT）+ 长期 refreshToken（旋转式，服务端只存哈希）；
 * - 数据：Supabase 云 Postgres（users / oauth_accounts / auth_sessions 等表）。
 *
 * 一个账号通三端：Web / 桌面 / 手机用同一套会话，云端只提供账号、计费与 OpenAI 兼容模型网关
 * （/v1/ai/models、/v1/ai/chat/completions），不涉及任何本机设备接入。
 */

// ---------- 账号 REST 契约 ----------

export const CloudEmailSchema = z.string().trim().toLowerCase().email().max(254);
export const CloudPasswordSchema = z.string().min(8).max(128);

const E164_RE = /^\+[1-9]\d{6,14}$/;
const CN_MOBILE_RE = /^\+861[3-9]\d{9}$/;

/**
 * 规范化手机号为 E.164 格式（例如 +8613800138000 / +14155550100）。
 * 支持全角数字/加号、空格、短横线、括号及 00 国际前缀；中国大陆号码（+86）校验 11 位号段。
 */
export function normalizeCloudPhone(raw: string, defaultCountryCode = "+86"): string | null {
  const ascii = raw
    .replace(/[０-９]/g, (ch) => String(ch.charCodeAt(0) - 0xff10))
    .replace(/＋/g, "+")
    .trim();
  if (!ascii) return null;

  let cleaned = ascii.replace(/[\s\-().]/g, "");
  if (cleaned.startsWith("00")) {
    cleaned = `+${cleaned.slice(2)}`;
  } else if (!cleaned.startsWith("+")) {
    if (!/^\d+$/.test(cleaned)) return null;
    const prefix = defaultCountryCode.trim().replace(/[^\d+]/g, "");
    const cc = prefix.startsWith("+") ? prefix : `+${prefix}`;
    if (!/^\+[1-9]\d{0,3}$/.test(cc)) return null;
    cleaned = `${cc}${cleaned}`;
  }

  if (!E164_RE.test(cleaned)) return null;
  if (cleaned.startsWith("+86") && !CN_MOBILE_RE.test(cleaned)) return null;
  return cleaned;
}

/** 手机号脱敏显示（用作新手机号账号默认昵称，避免完整手机号外露） */
export function maskCloudPhone(phone: string): string {
  const normalized = normalizeCloudPhone(phone) ?? phone.trim();
  if (normalized.startsWith("+86") && normalized.length === 14) {
    const local = normalized.slice(3);
    return `${local.slice(0, 3)}****${local.slice(7)}`;
  }
  if (normalized.length > 6) {
    return `${normalized.slice(0, 3)}****${normalized.slice(-4)}`;
  }
  return normalized;
}

/** 手机号友好展示（例如 +86 138 0013 8000） */
export function formatCloudPhone(phone: string): string {
  const normalized = normalizeCloudPhone(phone) ?? phone.trim();
  if (normalized.startsWith("+86") && normalized.length === 14) {
    const local = normalized.slice(3);
    return `+86 ${local.slice(0, 3)} ${local.slice(3, 7)} ${local.slice(7)}`;
  }
  return normalized;
}

export const CloudPhoneSchema = z
  .string()
  .transform((value, ctx) => {
    const normalized = normalizeCloudPhone(value);
    if (!normalized) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "请输入有效的手机号" });
      return z.NEVER;
    }
    return normalized;
  });

export const CloudUserProfileSchema = z.object({
  id: z.string(),
  email: z.union([CloudEmailSchema, z.literal("")]),
  emailVerified: z.boolean(),
  phone: CloudPhoneSchema.nullable().optional(),
  phoneVerified: z.boolean().optional(),
  displayName: z.string(),
  createdAt: z.number(),
  avatarKey: z.string().nullable().optional(),
  avatarUrl: z.string().nullable().optional(),
  profileUpdatedAt: z.number().optional()
});
export type CloudUserProfile = z.infer<typeof CloudUserProfileSchema>;

/** 返回用户的稳定账号标识（优先邮箱，其次手机号，最后 userId） */
export function cloudUserIdentity(user: Pick<CloudUserProfile, "id" | "email" | "phone">): string {
  return user.email || user.phone || user.id;
}

/** 邮箱验证码免密登录：发送登录验证码（60s 限频，不暴露邮箱是否已注册） */
export const CloudEmailCodeSendInputSchema = z.object({ email: CloudEmailSchema });
export type CloudEmailCodeSendInput = z.infer<typeof CloudEmailCodeSendInputSchema>;

/** 邮箱验证码免密登录：核验通过即登录，未注册邮箱自动创建账号 */
export const CloudEmailCodeLoginInputSchema = z.object({
  email: CloudEmailSchema,
  code: z.string().regex(/^\d{6}$/),
  deviceName: z.string().min(1).max(64).optional()
});
export type CloudEmailCodeLoginInput = z.infer<typeof CloudEmailCodeLoginInputSchema>;

/** 手机号短信验证码免密登录：发送 6 位验证码（60s 限频，不暴露手机号是否已注册） */
export const CloudPhoneCodeSendInputSchema = z.object({ phone: CloudPhoneSchema });
export type CloudPhoneCodeSendInput = z.infer<typeof CloudPhoneCodeSendInputSchema>;

/** 手机号短信验证码免密登录：核验通过即登录，未注册手机号自动创建账号 */
export const CloudPhoneCodeLoginInputSchema = z.object({
  phone: CloudPhoneSchema,
  code: z.string().regex(/^\d{6}$/),
  deviceName: z.string().min(1).max(64).optional()
});
export type CloudPhoneCodeLoginInput = z.infer<typeof CloudPhoneCodeLoginInputSchema>;

/** 桌面端浏览器统一授权完成：Web 侧已登录用户把新签发会话交付给指定 flowId */
export const CloudDesktopFlowCompleteInputSchema = z.object({
  flowId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/)
});
export type CloudDesktopFlowCompleteInput = z.infer<typeof CloudDesktopFlowCompleteInputSchema>;

/** @deprecated 邮箱密码注册已下线（Web / 桌面端），仅为历史客户端兼容保留 */
export const CloudRegisterInputSchema = z.object({
  email: CloudEmailSchema,
  password: CloudPasswordSchema,
  displayName: z.string().min(1).max(64).optional()
});
export type CloudRegisterInput = z.infer<typeof CloudRegisterInputSchema>;

export const CloudVerifyEmailInputSchema = z.object({
  email: CloudEmailSchema,
  code: z.string().regex(/^\d{6}$/)
});
export type CloudVerifyEmailInput = z.infer<typeof CloudVerifyEmailInputSchema>;

export const CloudResendCodeInputSchema = z.object({ email: CloudEmailSchema });
export type CloudResendCodeInput = z.infer<typeof CloudResendCodeInputSchema>;

/** @deprecated 找回密码已随密码登录下线，仅为历史客户端兼容保留：发送重置验证码（不暴露邮箱是否存在） */
export const CloudForgotPasswordInputSchema = z.object({ email: CloudEmailSchema });
export type CloudForgotPasswordInput = z.infer<typeof CloudForgotPasswordInputSchema>;

/** @deprecated 重置密码已随密码登录下线，仅为历史客户端兼容保留：核验后设置新密码并吊销全部会话 */
export const CloudResetPasswordInputSchema = z.object({
  email: CloudEmailSchema,
  code: z.string().regex(/^\d{6}$/),
  newPassword: CloudPasswordSchema
});
export type CloudResetPasswordInput = z.infer<typeof CloudResetPasswordInputSchema>;

/** @deprecated 邮箱密码登录已下线（Web / 桌面端改用邮箱验证码），仅为历史客户端兼容保留 */
export const CloudLoginInputSchema = z.object({
  email: CloudEmailSchema,
  password: z.string().min(1).max(128),
  deviceName: z.string().min(1).max(64).optional()
});
export type CloudLoginInput = z.infer<typeof CloudLoginInputSchema>;

/** 登录 / 刷新 / OAuth 兑换成功结果：双 Token 会话 */
export const CloudSessionSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  /** accessToken 过期时间（毫秒时间戳），客户端据此提前刷新 */
  accessExpiresAt: z.number(),
  refreshExpiresAt: z.number(),
  user: CloudUserProfileSchema
});
export type CloudSession = z.infer<typeof CloudSessionSchema>;

/** This projection, never the rotating token pair, may cross desktop IPC. */
export interface CloudSessionStatus {
  linked: boolean;
  cloudUrl: string;
  sessionId?: string;
  userId?: string;
  user?: CloudUserProfile;
  email?: string;
  phone?: string | null;
  displayName?: string;
  accessExpiresAt?: number;
  state?: "signed-out" | "ready" | "refreshing" | "retry" | "expired";
  issue?: string;
}

/** A renderer holds only the identity it is currently showing. */
export interface DesktopCloudAccount {
  user: CloudUserProfile;
  cloudUrl: string;
  sessionId: string;
}

export interface DesktopCloudScope {
  accountId: string;
  sessionId: string;
}

export type DesktopHistoryQuery = DesktopCloudScope & (
  | { kind: "conversations"; cursor?: string | null }
  | { kind: "messages"; conversationId: string; before?: string | null }
  | { kind: "events"; deviceId: string; taskId: string; beforeSeq?: number | null; limit?: number }
);

export type DesktopBillingQuery = DesktopCloudScope & { cloudUrl: string } & (
  | { kind: "overview" }
  | { kind: "redeem"; code: string }
);

export type DesktopCloudReply<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string; accountChanged?: boolean };

export const CloudRefreshInputSchema = z.object({ refreshToken: z.string().min(16).max(256) });
export type CloudRefreshInput = z.infer<typeof CloudRefreshInputSchema>;

export const CloudLogoutInputSchema = z.object({ refreshToken: z.string().min(16).max(256) });
export type CloudLogoutInput = z.infer<typeof CloudLogoutInputSchema>;

/** OAuth 授权码流程：start 返回跳转地址；callback 后 Web 用一次性 otc 兑换会话 */
export const CloudOAuthProviderSchema = z.enum(["github", "google"]);
export type CloudOAuthProvider = z.infer<typeof CloudOAuthProviderSchema>;

export const CloudOAuthExchangeInputSchema = z.object({
  otc: z.string().min(16).max(256),
  deviceName: z.string().min(1).max(64).optional()
});
export type CloudOAuthExchangeInput = z.infer<typeof CloudOAuthExchangeInputSchema>;

// ---------- 云端错误码 ----------

/** 云端账号错误码（与本地 AUTH_RPC_ERRORS 区间隔离） */
export const CLOUD_ERRORS = {
  /** 邮箱已被注册 */
  EMAIL_TAKEN: -33001,
  /** 邮箱尚未验证，禁止登录 */
  EMAIL_NOT_VERIFIED: -33002,
  /** 邮箱或密码错误 */
  INVALID_CREDENTIALS: -33003,
  /** 验证码错误或已过期 */
  INVALID_CODE: -33004,
  /** 触发限流 */
  RATE_LIMITED: -33005,
  /** 凭证缺失 / 过期 / 被撤销 */
  UNAUTHORIZED: -33006,
  /** 服务端未配置该 OAuth 渠道 */
  OAUTH_NOT_CONFIGURED: -33008,
  /** refreshToken 无效或已被旋转作废 */
  INVALID_REFRESH_TOKEN: -33009,
  /** 手机号已被绑定或注册 */
  PHONE_TAKEN: -33010,
  /** 服务端未配置短信验证码通道 */
  SMS_NOT_CONFIGURED: -33011
} as const;

export type CloudErrorCode = (typeof CLOUD_ERRORS)[keyof typeof CLOUD_ERRORS];
// ---------- 桌面端更新推送（服务端发布通知） ----------

/**
 * 服务端只广播「有新版本」这一提示（敲门），不替代签名校验：
 * 桌面端收到后仍以 Tauri updater 拉取的签名清单 latest.json 为唯一事实来源。
 * 契约：GET /v1/updates/stream（SSE，Authorization: Bearer accessToken）；
 * 事件名 update.available，data 为 DesktopUpdateRelease；服务端每 25s 发一条注释心跳。
 */
export const DESKTOP_UPDATE_EVENT = "update.available";
export const DESKTOP_UPDATE_STREAM_PATH = "/v1/updates/stream";
export const DESKTOP_UPDATE_LATEST_PATH = "/v1/updates/latest";
export const DESKTOP_UPDATE_PUBLISH_PATH = "/v1/updates/publish";
/** SSE 注释心跳周期；客户端连续两个周期收不到任何字节即可判定连接已死并重连 */
export const DESKTOP_UPDATE_HEARTBEAT_MS = 25_000;
/** 服务端在流开头下发的重连等待间隔（SSE retry 字段） */
export const DESKTOP_UPDATE_RETRY_MS = 5_000;

export const DesktopUpdateReleaseSchema = z.object({
  version: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/, "版本号格式非法"),
  /** 发布时间（毫秒时间戳）；与 version 一起构成事件 id：<version>:<publishedAt> */
  publishedAt: z.number().int().nonnegative(),
  /** 发布说明（可选，仅用于展示） */
  notes: z.string().max(8000).optional(),
  /** 签名清单地址（可选；默认即 tauri.conf.json 的 updater 端点） */
  manifestUrl: z.string().url().max(2048).optional(),
  /** 清单/安装包签名信息（可选，存在时仅作展示与核对线索） */
  signature: z.string().max(2048).optional()
});
export type DesktopUpdateRelease = z.infer<typeof DesktopUpdateReleaseSchema>;

/** 发布端提交的载荷：publishedAt 缺省由服务端补当前时间 */
export const DesktopUpdatePublishInputSchema = DesktopUpdateReleaseSchema.extend({
  publishedAt: z.number().int().nonnegative().optional()
});
export type DesktopUpdatePublishInput = z.infer<typeof DesktopUpdatePublishInputSchema>;
