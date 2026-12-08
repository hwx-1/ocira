import { z } from "zod";

/**
 * 商业化计费契约（唯一真源）。
 *
 * 模型：算力点（credits，整数）为统一计量单位。
 * - 订阅套餐按周期发放算力点；兑换码可开通套餐或直接充值算力点；
 * - official-cloud 云网关按模型费率（每 1K 输入/输出 token 折算算力点）实时扣减；
 * - BYOK（用户自带 Key）永远免费，不经云网关、不产生计费；
 * - 订单/支付渠道契约先行预留，当前以兑换码开通运营。
 */

// ---------- 套餐 ----------

export const BillingPlanSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** 展示价（分）；0 = 免费。当前仅展示，收款走兑换码 */
  priceCents: z.number(),
  currency: z.string(),
  /** 计费周期（天） */
  periodDays: z.number(),
  /** 每周期发放的算力点 */
  periodCredits: z.number(),
  features: z.array(z.string()),
  highlight: z.boolean().optional()
});
export type BillingPlan = z.infer<typeof BillingPlanSchema>;

// ---------- 模型费率（云网关公示） ----------

export const BillingModelPriceSchema = z.object({
  modelId: z.string(),
  displayName: z.string(),
  /** 每 1K 输入 token 消耗的算力点；0 = 免费模型 */
  inputPer1k: z.number(),
  outputPer1k: z.number(),
  free: z.boolean()
});
export type BillingModelPrice = z.infer<typeof BillingModelPriceSchema>;

// ---------- 账单总览 ----------

export const BillingOverviewSchema = z.object({
  plan: BillingPlanSchema,
  /** 付费套餐到期时间；免费档为 null */
  planExpiresAt: z.number().nullable(),
  balance: z.number(),
  /** 当前周期算力点发放时间（下次发放 = 该时间 + periodDays） */
  periodStartedAt: z.number(),
  usage30d: z.object({
    requests: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    credits: z.number()
  }),
  pricing: z.array(BillingModelPriceSchema)
});
export type BillingOverview = z.infer<typeof BillingOverviewSchema>;

// ---------- 用量与账本 ----------

export const BillingUsageRowSchema = z.object({
  id: z.string(),
  modelId: z.string(),
  upstreamModel: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  credits: z.number(),
  latencyMs: z.number(),
  status: z.enum(["ok", "upstream_error", "aborted"]),
  deviceId: z.string().nullable(),
  createdAt: z.number()
});
export type BillingUsageRow = z.infer<typeof BillingUsageRowSchema>;

export const BillingLedgerKindSchema = z.enum(["grant", "redeem", "usage", "adjust"]);
export type BillingLedgerKind = z.infer<typeof BillingLedgerKindSchema>;

export const BillingLedgerRowSchema = z.object({
  id: z.string(),
  kind: BillingLedgerKindSchema,
  /** 正数入账 / 负数扣减 */
  amount: z.number(),
  balanceAfter: z.number(),
  note: z.string().nullable(),
  createdAt: z.number()
});
export type BillingLedgerRow = z.infer<typeof BillingLedgerRowSchema>;

// ---------- 兑换码 ----------

export const BillingRedeemInputSchema = z.object({
  code: z.string().trim().min(6).max(64)
});
export type BillingRedeemInput = z.infer<typeof BillingRedeemInputSchema>;

export const BillingRedeemResultSchema = z.object({
  kind: z.enum(["plan", "credits"]),
  planId: z.string().nullable(),
  credits: z.number(),
  balance: z.number(),
  planExpiresAt: z.number().nullable()
});
export type BillingRedeemResult = z.infer<typeof BillingRedeemResultSchema>;

// ---------- 订单（支付渠道预留位） ----------

export const BillingCreateOrderInputSchema = z.object({
  productId: z.string().min(1).max(64)
});
export type BillingCreateOrderInput = z.infer<typeof BillingCreateOrderInputSchema>;

export const BillingOrderSchema = z.object({
  id: z.string(),
  productId: z.string(),
  amountCents: z.number(),
  currency: z.string(),
  channel: z.string(),
  status: z.enum(["pending", "paid", "failed", "refunded"]),
  createdAt: z.number(),
  paidAt: z.number().nullable()
});
export type BillingOrder = z.infer<typeof BillingOrderSchema>;

// ---------- 管理端（ADMIN_API_KEY 鉴权） ----------

export const AdminCreateRedeemCodesInputSchema = z.object({
  kind: z.enum(["plan", "credits"]),
  /** kind=plan 时必填 */
  planId: z.string().optional(),
  /** kind=credits 时必填：充值算力点数 */
  credits: z.number().int().positive().optional(),
  /** kind=plan 时的开通天数（默认 30） */
  durationDays: z.number().int().positive().max(3660).optional(),
  /** 生成数量（1~100） */
  count: z.number().int().min(1).max(100).default(1),
  /** 单码可被多少个不同账号兑换（默认 1 = 一码一用） */
  maxRedemptions: z.number().int().min(1).max(100_000).optional(),
  /** 码本身的失效时间（毫秒时间戳） */
  expiresAt: z.number().optional(),
  note: z.string().max(256).optional()
});
export type AdminCreateRedeemCodesInput = z.infer<typeof AdminCreateRedeemCodesInputSchema>;

export const AdminAdjustBalanceInputSchema = z.object({
  amount: z.number().int(),
  note: z.string().max(256).optional()
});
export type AdminAdjustBalanceInput = z.infer<typeof AdminAdjustBalanceInputSchema>;

/** 计费错误码（延续 CLOUD_ERRORS 区间） */
export const BILLING_ERRORS = {
  /** 算力点余额不足 */
  INSUFFICIENT_BALANCE: -33011,
  /** 云网关未提供该模型 / 模型已下线 */
  MODEL_NOT_AVAILABLE: -33012,
  /** 兑换码不存在或已失效 */
  INVALID_REDEEM_CODE: -33013,
  /** 兑换码已被兑完 */
  REDEEM_EXHAUSTED: -33014,
  /** 当前账号已兑换过该码 */
  ALREADY_REDEEMED: -33015,
  /** 管理端密钥缺失或错误 */
  ADMIN_UNAUTHORIZED: -33016,
  /** 在线支付渠道未开通（当前走兑换码） */
  PAYMENT_NOT_ENABLED: -33017
} as const;

export type BillingErrorCode = (typeof BILLING_ERRORS)[keyof typeof BILLING_ERRORS];