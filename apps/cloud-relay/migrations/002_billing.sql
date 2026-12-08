-- MyAgent Cloud Relay — 商业化计费 schema（002）
-- 算力点（credits）为统一计量单位：套餐按周期发放，云网关按模型费率实时扣减。
-- BYOK（用户自带 Key）不经云网关，永远免费。

-- 计费账户：余额 + 当前套餐 + 周期发放锚点
CREATE TABLE IF NOT EXISTS billing_accounts (
  user_id           TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance           BIGINT NOT NULL DEFAULT 0,
  plan_id           TEXT NOT NULL DEFAULT 'free',
  plan_expires_at   BIGINT,
  period_started_at BIGINT NOT NULL DEFAULT 0,
  updated_at        BIGINT NOT NULL
);

-- 账本（append-only）：发放 / 兑换 / 用量扣减 / 人工调整，全部留痕可审计
CREATE TABLE IF NOT EXISTS billing_ledger (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,
  amount        BIGINT NOT NULL,
  balance_after BIGINT NOT NULL,
  ref_id        TEXT,
  note          TEXT,
  created_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_billing_ledger_user ON billing_ledger(user_id, created_at);

-- 云网关请求级用量：token 计量 + 算力点扣费 + 延迟与状态
CREATE TABLE IF NOT EXISTS ai_usage_logs (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id      TEXT,
  model_id       TEXT NOT NULL,
  upstream_model TEXT NOT NULL,
  input_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens  INTEGER NOT NULL DEFAULT 0,
  credits        BIGINT NOT NULL DEFAULT 0,
  latency_ms     INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL,
  created_at     BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_user ON ai_usage_logs(user_id, created_at);

-- 兑换码：只存 SHA-256 摘要，明文仅在生成时返回一次
CREATE TABLE IF NOT EXISTS redeem_codes (
  id              TEXT PRIMARY KEY,
  code_hash       TEXT NOT NULL UNIQUE,
  kind            TEXT NOT NULL,
  plan_id         TEXT,
  credits         BIGINT NOT NULL DEFAULT 0,
  duration_days   INTEGER NOT NULL DEFAULT 30,
  max_redemptions INTEGER NOT NULL DEFAULT 1,
  redeemed_count  INTEGER NOT NULL DEFAULT 0,
  expires_at      BIGINT,
  note            TEXT,
  created_at      BIGINT NOT NULL
);

-- 兑换记录：同一账号对同一码只能兑换一次（主键约束兜底并发）
CREATE TABLE IF NOT EXISTS redeem_records (
  code_id     TEXT NOT NULL REFERENCES redeem_codes(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redeemed_at BIGINT NOT NULL,
  PRIMARY KEY (code_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_redeem_records_user ON redeem_records(user_id);

-- 订单（支付渠道预留位）：当前 channel=manual（兑换码/人工），后续接 Stripe / 微信 / 支付宝零改表
CREATE TABLE IF NOT EXISTS billing_orders (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id   TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  currency     TEXT NOT NULL DEFAULT 'CNY',
  channel      TEXT NOT NULL DEFAULT 'manual',
  status       TEXT NOT NULL DEFAULT 'pending',
  payload      TEXT,
  created_at   BIGINT NOT NULL,
  paid_at      BIGINT
);
CREATE INDEX IF NOT EXISTS idx_billing_orders_user ON billing_orders(user_id, created_at);