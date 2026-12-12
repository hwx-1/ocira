import {
  AdminCreateRedeemCodesInputSchema,
  BILLING_ERRORS,
  BillingRedeemInputSchema,
  type AdminCreateRedeemCodesInput,
  type BillingLedgerRow,
  type BillingOrder,
  type BillingRedeemResult,
  type BillingUsageRow
} from "@myagent/protocol-sdk";
import { CloudApiError } from "../auth/service.js";
import { randomId, randomToken, sha256 } from "../auth/tokens.js";
import type { RelayDb } from "../db/index.js";
import { BILLING_PLANS, getPlan } from "./plans.js";
import { relayConfig } from "../config.js";

const DAY_MS = 24 * 3600_000;

interface BillingAccountRow {
  user_id: string;
  balance: string | number;
  plan_id: string;
  plan_expires_at: string | number | null;
  period_started_at: string | number;
  updated_at: string | number;
}

interface RedeemCodeRow {
  id: string;
  kind: string;
  plan_id: string | null;
  credits: string | number;
  duration_days: number;
  max_redemptions: number;
  redeemed_count: number;
  expires_at: string | number | null;
  note: string | null;
}

function num(value: string | number | null | undefined): number {
  return Number(value ?? 0);
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return e?.code === "23505" || /duplicate key|unique constraint/i.test(e?.message ?? "");
}

/** 兑换码明文格式：MYA-XXXX-XXXX-XXXX（大写 hex，便于口述与印刷） */
function newRedeemCode(): string {
  const hex = randomToken(6).toUpperCase();
  return `MYA-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

/**
 * 计费服务：算力点余额 + 套餐周期发放 + 兑换码 + 用量账本。
 * 扣减采用「预检余额 + 事后原子扣减」：单条 UPDATE 原子完成，允许小幅透支，
 * 下一次请求预检即拦截，避免分布式事务与长事务锁。
 */
export class BillingService {
  constructor(private db: RelayDb) {}

  // ---------- 账户与周期发放 ----------

  private async ensureAccount(userId: string): Promise<BillingAccountRow> {
    await this.db.query(
      `INSERT INTO billing_accounts (user_id, balance, plan_id, plan_expires_at, period_started_at, updated_at)
       VALUES ($1, 0, 'free', NULL, 0, $2)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId, Date.now()]
    );
    const rows = await this.db.query<BillingAccountRow>("SELECT * FROM billing_accounts WHERE user_id = $1", [userId]);
    return rows[0];
  }

  /** 惰性周期结算：付费到期自动降回免费档；跨周期自动发放当期算力点 */
  private async rollover(userId: string, row: BillingAccountRow): Promise<BillingAccountRow> {
    const now = Date.now();
    let current = row;

    const paidExpired =
      current.plan_id !== "free" && current.plan_expires_at !== null && num(current.plan_expires_at) <= now;
    if (paidExpired) {
      const rows = await this.db.query<BillingAccountRow>(
        `UPDATE billing_accounts SET plan_id = 'free', plan_expires_at = NULL, period_started_at = 0, updated_at = $2
         WHERE user_id = $1 AND plan_id <> 'free' AND plan_expires_at <= $2 RETURNING *`,
        [userId, now]
      );
      current = rows[0] ?? await this.ensureAccount(userId);
    }

    const plan = getPlan(current.plan_id);
    if (now - num(current.period_started_at) >= plan.periodDays * DAY_MS) {
      const rows = await this.db.query<BillingAccountRow>(
        `WITH grant_credits AS (
           UPDATE billing_accounts SET balance = balance + $3, period_started_at = $2, updated_at = $2
           WHERE user_id = $1 AND plan_id = $4 AND period_started_at = $5 RETURNING *
         ), ledger AS (
           INSERT INTO billing_ledger (id, user_id, kind, amount, balance_after, note, created_at)
           SELECT $6, user_id, 'grant', $3, balance, $7, $2 FROM grant_credits
         ) SELECT * FROM grant_credits`,
        [userId, now, plan.periodCredits, plan.id, num(current.period_started_at), randomId("led"), `${plan.name}周期发放`]
      );
      current = rows[0] ?? await this.ensureAccount(userId);
    }
    return current;
  }

  private async atomicAdd(userId: string, amount: number): Promise<number> {
    const rows = await this.db.query<{ balance: string | number }>(
      "UPDATE billing_accounts SET balance = balance + $2, updated_at = $3 WHERE user_id = $1 RETURNING balance",
      [userId, amount, Date.now()]
    );
    return num(rows[0]?.balance);
  }

  private async appendLedger(
    userId: string,
    kind: string,
    amount: number,
    balanceAfter: number,
    refId: string | null,
    note: string | null
  ) {
    await this.db.query(
      "INSERT INTO billing_ledger (id, user_id, kind, amount, balance_after, ref_id, note, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [randomId("led"), userId, kind, amount, balanceAfter, refId, note, Date.now()]
    );
  }

  // ---------- 查询 ----------

  public async overview(userId: string) {
    const row = await this.rollover(userId, await this.ensureAccount(userId));
    const plan = getPlan(row.plan_id);
    const since = Date.now() - 30 * DAY_MS;
    const agg = await this.db.query<{ requests: string | number; input_tokens: string | number; output_tokens: string | number; credits: string | number }>(
      `SELECT COUNT(*) AS requests, COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens, COALESCE(SUM(credits), 0) AS credits
       FROM ai_usage_logs WHERE user_id = $1 AND created_at >= $2`,
      [userId, since]
    );
    return {
      plan,
      planExpiresAt: row.plan_expires_at === null ? null : num(row.plan_expires_at),
      balance: num(row.balance),
      periodStartedAt: num(row.period_started_at),
      usage30d: {
        requests: num(agg[0]?.requests),
        inputTokens: num(agg[0]?.input_tokens),
        outputTokens: num(agg[0]?.output_tokens),
        credits: num(agg[0]?.credits)
      }
    };
  }

  public async listUsage(userId: string, limit = 50): Promise<BillingUsageRow[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT * FROM ai_usage_logs WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2",
      [userId, Math.min(limit, 200)]
    );
    return rows.map((r) => ({
      id: String(r.id),
      modelId: String(r.model_id),
      upstreamModel: String(r.upstream_model),
      inputTokens: num(r.input_tokens as number),
      outputTokens: num(r.output_tokens as number),
      credits: num(r.credits as number),
      latencyMs: num(r.latency_ms as number),
      status: r.status as BillingUsageRow["status"],
      createdAt: num(r.created_at as number)
    }));
  }

  public async listLedger(userId: string, limit = 50): Promise<BillingLedgerRow[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT * FROM billing_ledger WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2",
      [userId, Math.min(limit, 200)]
    );
    return rows.map((r) => ({
      id: String(r.id),
      kind: r.kind as BillingLedgerRow["kind"],
      amount: num(r.amount as number),
      balanceAfter: num(r.balance_after as number),
      note: (r.note as string | null) ?? null,
      createdAt: num(r.created_at as number)
    }));
  }

  // ---------- 云网关计量钩子 ----------

  /** 请求前预检：未开启算力点限制时全部放行；开启时免费模型放行、付费模型要求余额为正 */
  public async assertCanUse(userId: string, modelFree: boolean): Promise<void> {
    if (!relayConfig.enforceCredits) return;
    const row = await this.rollover(userId, await this.ensureAccount(userId));
    if (!modelFree && num(row.balance) <= 0) {
      throw new CloudApiError(BILLING_ERRORS.INSUFFICIENT_BALANCE, 402, "算力点余额不足，请兑换充值或升级套餐");
    }
  }

  /** 一次推理请求的用量、余额与账本一起提交。相同请求 ID 重试结算时只扣一次。 */
  public async settleUsage(row: {
    id: string;
    userId: string;
    modelId: string;
    upstreamModel: string;
    inputTokens: number;
    outputTokens: number;
    credits: number;
    latencyMs: number;
    status: "ok" | "upstream_error" | "aborted";
  }): Promise<void> {
    const debitCredits = relayConfig.enforceCredits ? row.credits : 0;
    await this.db.query(
      `WITH usage AS (
         INSERT INTO ai_usage_logs (id, user_id, model_id, upstream_model, input_tokens, output_tokens, credits, latency_ms, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (id) DO NOTHING RETURNING id, user_id, credits, created_at
       ), debit AS (
         UPDATE billing_accounts AS account SET balance = account.balance - usage.credits, updated_at = usage.created_at
         FROM usage WHERE account.user_id = usage.user_id AND usage.credits > 0
         RETURNING account.user_id, account.balance, usage.id, usage.credits, usage.created_at
       )
       INSERT INTO billing_ledger (id, user_id, kind, amount, balance_after, ref_id, note, created_at)
       SELECT $11, user_id, 'usage', -credits, balance, id, $12, created_at FROM debit`,
      [row.id, row.userId, row.modelId, row.upstreamModel, row.inputTokens, row.outputTokens, debitCredits,
        row.latencyMs, row.status, Date.now(), randomId("led"), `${row.modelId} 用量扣减`]
    );
  }

  // ---------- 兑换码 ----------

  public async redeem(userId: string, rawInput: unknown): Promise<BillingRedeemResult> {
    const input = BillingRedeemInputSchema.parse(rawInput);
    await this.ensureAccount(userId);

    const rows = await this.db.query<RedeemCodeRow>("SELECT * FROM redeem_codes WHERE code_hash = $1", [sha256(normalizeCode(input.code))]);
    const code = rows[0];
    if (!code || (code.expires_at !== null && num(code.expires_at) <= Date.now())) {
      throw new CloudApiError(BILLING_ERRORS.INVALID_REDEEM_CODE, 400, "兑换码不存在或已失效");
    }

    // 1) 先占「同账号同码」坑位（主键约束兜底并发重复兑换）
    try {
      await this.db.query("INSERT INTO redeem_records (code_id, user_id, redeemed_at) VALUES ($1, $2, $3)", [code.id, userId, Date.now()]);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new CloudApiError(BILLING_ERRORS.ALREADY_REDEEMED, 400, "该兑换码已被当前账号使用");
      }
      throw err;
    }

    // 2) 原子抢占兑换次数；失败回滚坑位
    const claimed = await this.db.query<{ id: string }>(
      "UPDATE redeem_codes SET redeemed_count = redeemed_count + 1 WHERE id = $1 AND redeemed_count < max_redemptions RETURNING id",
      [code.id]
    );
    if (claimed.length === 0) {
      await this.db.query("DELETE FROM redeem_records WHERE code_id = $1 AND user_id = $2", [code.id, userId]);
      throw new CloudApiError(BILLING_ERRORS.REDEEM_EXHAUSTED, 400, "兑换码已被兑完");
    }

    // 3) 发放权益
    const now = Date.now();
    if (code.kind === "plan") {
      const plan = getPlan(code.plan_id ?? "pro");
      const current = await this.ensureAccount(userId);
      const base = Math.max(now, num(current.plan_expires_at));
      const expiresAt = base + code.duration_days * DAY_MS;
      await this.db.query(
        "UPDATE billing_accounts SET plan_id = $2, plan_expires_at = $3, period_started_at = $4, updated_at = $4 WHERE user_id = $1",
        [userId, plan.id, expiresAt, now]
      );
      const balance = await this.atomicAdd(userId, plan.periodCredits);
      await this.appendLedger(userId, "redeem", plan.periodCredits, balance, code.id, `兑换开通${plan.name}（${code.duration_days} 天）`);
      return { kind: "plan", planId: plan.id, credits: plan.periodCredits, balance, planExpiresAt: expiresAt };
    }

    const credits = num(code.credits);
    const balance = await this.atomicAdd(userId, credits);
    await this.appendLedger(userId, "redeem", credits, balance, code.id, "兑换码充值算力点");
    const account = await this.ensureAccount(userId);
    return {
      kind: "credits",
      planId: null,
      credits,
      balance,
      planExpiresAt: account.plan_expires_at === null ? null : num(account.plan_expires_at)
    };
  }

  // ---------- 订单（支付渠道预留位） ----------

  public async createOrder(userId: string, productId: string): Promise<{ order: BillingOrder; paymentEnabled: boolean; message: string }> {
    const plan = BILLING_PLANS.find((p) => p.id === productId);
    if (!plan || plan.priceCents <= 0) {
      throw new CloudApiError(-32602, 400, "商品不存在或无需购买");
    }
    const id = randomId("ord");
    const now = Date.now();
    await this.db.query(
      `INSERT INTO billing_orders (id, user_id, product_id, amount_cents, currency, channel, status, payload, created_at, paid_at)
       VALUES ($1, $2, $3, $4, $5, 'manual', 'pending', NULL, $6, NULL)`,
      [id, userId, plan.id, plan.priceCents, plan.currency, now]
    );
    return {
      order: { id, productId: plan.id, amountCents: plan.priceCents, currency: plan.currency, channel: "manual", status: "pending", createdAt: now, paidAt: null },
      paymentEnabled: false,
      message: "在线支付渠道即将开通，当前请使用兑换码开通套餐"
    };
  }

  public async listOrders(userId: string, limit = 20): Promise<BillingOrder[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT * FROM billing_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2",
      [userId, Math.min(limit, 100)]
    );
    return rows.map((r) => ({
      id: String(r.id),
      productId: String(r.product_id),
      amountCents: num(r.amount_cents as number),
      currency: String(r.currency),
      channel: String(r.channel),
      status: r.status as BillingOrder["status"],
      createdAt: num(r.created_at as number),
      paidAt: r.paid_at === null ? null : num(r.paid_at as number)
    }));
  }

  // ---------- 管理端 ----------

  public async adminCreateRedeemCodes(rawInput: unknown): Promise<{ codes: string[]; kind: string; planId: string | null; credits: number }> {
    const input: AdminCreateRedeemCodesInput = AdminCreateRedeemCodesInputSchema.parse(rawInput);
    if (input.kind === "plan" && !BILLING_PLANS.some((p) => p.id === (input.planId ?? ""))) {
      throw new CloudApiError(-32602, 400, "planId 不存在");
    }
    if (input.kind === "credits" && !input.credits) {
      throw new CloudApiError(-32602, 400, "kind=credits 时必须提供 credits");
    }
    const codes: string[] = [];
    for (let i = 0; i < input.count; i++) {
      const code = newRedeemCode();
      codes.push(code);
      await this.db.query(
        `INSERT INTO redeem_codes (id, code_hash, kind, plan_id, credits, duration_days, max_redemptions, redeemed_count, expires_at, note, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $10)`,
        [
          randomId("rc"),
          sha256(code),
          input.kind,
          input.kind === "plan" ? input.planId : null,
          input.kind === "credits" ? input.credits : 0,
          input.durationDays ?? 30,
          input.maxRedemptions ?? 1,
          input.expiresAt ?? null,
          input.note ?? null,
          Date.now()
        ]
      );
    }
    // 明文仅本次返回，服务端只存哈希
    return { codes, kind: input.kind, planId: input.kind === "plan" ? (input.planId ?? null) : null, credits: input.credits ?? 0 };
  }

  public async adminListRedeemCodes(limit = 100) {
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT id, kind, plan_id, credits, duration_days, max_redemptions, redeemed_count, expires_at, note, created_at FROM redeem_codes ORDER BY created_at DESC LIMIT $1",
      [Math.min(limit, 500)]
    );
    return rows.map((r) => ({
      id: String(r.id),
      kind: String(r.kind),
      planId: (r.plan_id as string | null) ?? null,
      credits: num(r.credits as number),
      durationDays: num(r.duration_days as number),
      maxRedemptions: num(r.max_redemptions as number),
      redeemedCount: num(r.redeemed_count as number),
      expiresAt: r.expires_at === null ? null : num(r.expires_at as number),
      note: (r.note as string | null) ?? null,
      createdAt: num(r.created_at as number)
    }));
  }

  public async adminAdjustBalance(userId: string, amount: number, note?: string) {
    await this.ensureAccount(userId);
    const balance = await this.atomicAdd(userId, amount);
    await this.appendLedger(userId, "adjust", amount, balance, null, note ?? "管理员调整");
    return { userId, balance };
  }

  /** 人工确认收款后完成订单：按商品发放套餐权益（支付渠道接入后由回调触发同一方法） */
  public async adminCompleteOrder(orderId: string) {
    const rows = await this.db.query<Record<string, unknown>>("SELECT * FROM billing_orders WHERE id = $1", [orderId]);
    const order = rows[0];
    if (!order) throw new CloudApiError(-32602, 404, "订单不存在");
    if (order.status === "paid") throw new CloudApiError(-32602, 400, "订单已完成，请勿重复操作");
    const plan = getPlan(String(order.product_id));
    const userId = String(order.user_id);
    await this.ensureAccount(userId);
    const now = Date.now();
    const current = await this.ensureAccount(userId);
    const expiresAt = Math.max(now, num(current.plan_expires_at)) + plan.periodDays * DAY_MS;
    await this.db.query(
      "UPDATE billing_accounts SET plan_id = $2, plan_expires_at = $3, period_started_at = $4, updated_at = $4 WHERE user_id = $1",
      [userId, plan.id, expiresAt, now]
    );
    const balance = await this.atomicAdd(userId, plan.periodCredits);
    await this.appendLedger(userId, "redeem", plan.periodCredits, balance, orderId, `订单开通${plan.name}`);
    await this.db.query("UPDATE billing_orders SET status = 'paid', paid_at = $2 WHERE id = $1", [orderId, now]);
    return { orderId, userId, planId: plan.id, planExpiresAt: expiresAt, balance };
  }
}
