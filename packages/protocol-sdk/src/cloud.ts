import { z } from "zod";

/**
 * 云端账号契约（唯一真源）。
 *
 * 身份体系（apps/cloud-relay）：
 * - 注册登录：邮箱验证码免密登录（未注册邮箱验证通过即自动建号）与 GitHub / Google OAuth；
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

export const CloudUserProfileSchema = z.object({
  id: z.string(),
  email: CloudEmailSchema,
  emailVerified: z.boolean(),
  displayName: z.string(),
  createdAt: z.number(),
  avatarKey: z.string().nullable().optional(),
  /** 头像短时访问地址（由服务端按需签名返回，非长期凭证）。 */
  avatarUrl: z.string().nullable().optional(),
  profileUpdatedAt: z.number().optional()
});
export type CloudUserProfile = z.infer<typeof CloudUserProfileSchema>;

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
  INVALID_REFRESH_TOKEN: -33009
} as const;

export type CloudErrorCode = (typeof CLOUD_ERRORS)[keyof typeof CLOUD_ERRORS];