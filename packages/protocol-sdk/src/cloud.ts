import { z } from "zod";
import { RpcRequestSchema } from "./rpc.js";

/**
 * 商业化云端账号与跨端中继契约（唯一真源）。
 *
 * 身份体系（apps/cloud-relay）：
 * - 注册登录：邮箱验证码免密登录（未注册邮箱验证通过即自动建号）与 GitHub / Google OAuth；
 *   邮箱 + 密码旧接口仅为兼容历史客户端保留，Web / 桌面端已不再使用；
 * - 凭证：短期 accessToken（JWT）+ 长期 refreshToken（旋转式，服务端只存哈希）；
 * - 数据：Supabase 云 Postgres（users / oauth_accounts / auth_sessions / devices 等表）。
 *
 * 跨端消息（手机 ↔ 桌面）：
 * - 桌面 Daemon 凭 deviceToken 出站 WSS 连中继，注册为该用户名下的一台 device；
 * - 手机 / Web 客户端凭 accessToken 连中继，按 userId 隔离路由 JSON-RPC 与事件；
 * - 业务消息体完全复用 rpc.ts 的 RpcRequest / DaemonEvent，中继只做信封转发，不解析业务。
 */

// ---------- 账号 REST 契约 ----------

export const CloudEmailSchema = z.string().trim().toLowerCase().email().max(254);
export const CloudPasswordSchema = z.string().min(8).max(128);

export const CloudUserProfileSchema = z.object({
  id: z.string(),
  email: CloudEmailSchema,
  emailVerified: z.boolean(),
  displayName: z.string(),
  createdAt: z.number()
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

// ---------- 设备（桌面 Daemon）注册契约 ----------

export const CloudDevicePlatformSchema = z.enum(["macos", "windows", "linux"]);
export type CloudDevicePlatform = z.infer<typeof CloudDevicePlatformSchema>;

export const CloudDeviceSchema = z.object({
  id: z.string(),
  deviceName: z.string(),
  platform: CloudDevicePlatformSchema,
  createdAt: z.number(),
  lastOnlineAt: z.number().nullable(),
  online: z.boolean()
});
export type CloudDevice = z.infer<typeof CloudDeviceSchema>;

export const CloudCreateDeviceInputSchema = z.object({
  deviceName: z.string().min(1).max(64),
  platform: CloudDevicePlatformSchema
});
export type CloudCreateDeviceInput = z.infer<typeof CloudCreateDeviceInputSchema>;

/** deviceToken 仅在创建时返回一次，服务端只存哈希 */
export const CloudCreateDeviceResultSchema = z.object({
  device: CloudDeviceSchema,
  deviceToken: z.string()
});
export type CloudCreateDeviceResult = z.infer<typeof CloudCreateDeviceResultSchema>;

// ---------- 移动端离线推送设置 ----------

export const CloudPushSettingsSchema = z.object({
  barkKey: z.string().max(256).optional(),
  telegramChatId: z.string().max(64).optional(),
  feishuWebhook: z.string().url().max(512).optional()
});
export type CloudPushSettings = z.infer<typeof CloudPushSettingsSchema>;

// ---------- 中继 WebSocket 信封 ----------

/** 客户端 → 中继：把标准 JSON-RPC 请求投递到指定桌面设备 */
export const RelayClientRequestSchema = z.object({
  kind: z.literal("rpc"),
  deviceId: z.string().min(1),
  request: RpcRequestSchema
});
export type RelayClientRequest = z.infer<typeof RelayClientRequestSchema>;

/** 中继 → 桌面 Daemon：rid 为中继分配的全局请求号，用于回程路由 */
export const RelayToAgentSchema = z.union([
  z.object({ kind: z.literal("welcome"), deviceId: z.string(), userId: z.string() }),
  z.object({ kind: z.literal("rpc.request"), rid: z.string(), request: RpcRequestSchema }),
  z.object({ kind: z.literal("relay.ping") })
]);
export type RelayToAgentMessage = z.infer<typeof RelayToAgentSchema>;

/** 桌面 Daemon → 中继：RPC 响应回传 / 任务事件上报（event 即 rpc.ts 的 DaemonEvent） */
export const RelayFromAgentSchema = z.union([
  z.object({ kind: z.literal("rpc.response"), rid: z.string(), response: z.record(z.unknown()) }),
  z.object({ kind: z.literal("event"), event: z.record(z.unknown()) }),
  z.object({ kind: z.literal("relay.pong") })
]);
export type RelayFromAgentMessage = z.infer<typeof RelayFromAgentSchema>;

/** 中继 → 客户端：响应回程 / 事件广播 / 设备在线状态推送 / 信封级错误 */
export const RelayToClientSchema = z.union([
  z.object({ kind: z.literal("welcome"), userId: z.string(), devices: z.array(CloudDeviceSchema) }),
  z.object({ kind: z.literal("rpc.response"), deviceId: z.string(), response: z.record(z.unknown()) }),
  z.object({ kind: z.literal("event"), deviceId: z.string(), event: z.record(z.unknown()) }),
  z.object({ kind: z.literal("devices"), devices: z.array(CloudDeviceSchema) }),
  z.object({
    kind: z.literal("error"),
    code: z.number(),
    message: z.string(),
    /** 关联的原始 RPC 请求 id（可回程给客户端 pending 表时携带） */
    requestId: z.union([z.string(), z.number()]).optional(),
    deviceId: z.string().optional()
  })
]);
export type RelayToClientMessage = z.infer<typeof RelayToClientSchema>;

/** 云端账号 / 中继错误码（与本地 AUTH_RPC_ERRORS 区间隔离） */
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
  /** 目标桌面设备不在线 */
  DEVICE_OFFLINE: -33007,
  /** 服务端未配置该 OAuth 渠道 */
  OAUTH_NOT_CONFIGURED: -33008,
  /** refreshToken 无效或已被旋转作废 */
  INVALID_REFRESH_TOKEN: -33009,
  /** 设备不存在或不属于当前用户 */
  DEVICE_NOT_FOUND: -33010
} as const;

export type CloudErrorCode = (typeof CLOUD_ERRORS)[keyof typeof CLOUD_ERRORS];