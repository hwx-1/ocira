import { z } from "zod";

/**
 * 跨端鉴权契约（唯一真源）。
 *
 * Phase 1（personal 模式）：本机访问密码 + 会话 Token。
 * - 未初始化密码前 Daemon 保持开放接入（兼容历史 Web / CLI 客户端）；
 * - 一旦通过 auth.setup 设置密码，所有连接必须经 auth.login / auth.verify
 *   完成连接级鉴权后才能调用业务方法；
 * - Phase 3 商业化多租户账号体系在此契约上扩展，客户端无需重写。
 */

/** 访问密码策略：8~128 位 */
export const AuthPasswordSchema = z.string().min(8).max(128);

export const AuthSetupInputSchema = z.object({
  password: AuthPasswordSchema,
  deviceName: z.string().min(1).max(64).optional()
});
export type AuthSetupInput = z.infer<typeof AuthSetupInputSchema>;

export const AuthLoginInputSchema = z.object({
  password: z.string().min(1).max(128),
  deviceName: z.string().min(1).max(64).optional()
});
export type AuthLoginInput = z.infer<typeof AuthLoginInputSchema>;

export const AuthVerifyInputSchema = z.object({
  token: z.string().min(16).max(256)
});
export type AuthVerifyInput = z.infer<typeof AuthVerifyInputSchema>;

export const AuthLogoutInputSchema = z.object({
  token: z.string().min(16).max(256)
});
export type AuthLogoutInput = z.infer<typeof AuthLogoutInputSchema>;

/** auth.status 结果：是否已设置访问密码 + 当前连接是否已鉴权 */
export const AuthStatusResultSchema = z.object({
  initialized: z.boolean(),
  authenticated: z.boolean(),
  mode: z.enum(["personal", "commercial"])
});
export type AuthStatusResult = z.infer<typeof AuthStatusResultSchema>;

/** auth.setup / auth.login 成功结果：签发的会话凭证 */
export const AuthSessionSchema = z.object({
  token: z.string(),
  expiresAt: z.number(),
  deviceName: z.string()
});
export type AuthSession = z.infer<typeof AuthSessionSchema>;

/** auth.verify 结果 */
export const AuthVerifyResultSchema = z.object({
  valid: z.boolean(),
  expiresAt: z.number().optional()
});
export type AuthVerifyResult = z.infer<typeof AuthVerifyResultSchema>;

/** 鉴权相关 JSON-RPC 错误码（服务端自定义区间） */
export const AUTH_RPC_ERRORS = {
  /** 连接未鉴权，禁止调用业务方法 */
  UNAUTHORIZED: -32001,
  /** 访问密码已初始化，禁止重复 setup */
  ALREADY_INITIALIZED: -32002,
  /** 密码错误 */
  INVALID_CREDENTIALS: -32003,
  /** 尚未设置访问密码，无法 login */
  NOT_INITIALIZED: -32004,
  /** 登录失败次数过多，触发限流 */
  RATE_LIMITED: -32005
} as const;

export type AuthRpcErrorCode = (typeof AUTH_RPC_ERRORS)[keyof typeof AUTH_RPC_ERRORS];