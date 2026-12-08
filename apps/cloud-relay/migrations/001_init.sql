-- MyAgent Cloud Relay — 账号与中继初始schema
-- 目标库：Supabase 云 Postgres（可直接粘贴到 Supabase SQL Editor 执行）；
-- 本地开发由 PGlite 自动执行同一份迁移，保证 SQL 语义一致。

CREATE TABLE IF NOT EXISTS schema_migrations (
  version     TEXT PRIMARY KEY,
  applied_at  BIGINT NOT NULL
);

-- 用户主表：密码 scrypt 加盐哈希，明文永不落盘
CREATE TABLE IF NOT EXISTS users (
  id             TEXT PRIMARY KEY,
  email          TEXT NOT NULL UNIQUE,
  password_hash  TEXT,
  password_salt  TEXT,
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  display_name   TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active',
  created_at     BIGINT NOT NULL,
  last_login_at  BIGINT
);

-- 第三方身份绑定（GitHub / Google），一个用户可绑定多个渠道
CREATE TABLE IF NOT EXISTS oauth_accounts (
  provider         TEXT NOT NULL,
  provider_user_id TEXT NOT NULL,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email            TEXT,
  created_at       BIGINT NOT NULL,
  PRIMARY KEY (provider, provider_user_id)
);
CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user ON oauth_accounts(user_id);

-- 刷新会话：refreshToken 只存 SHA-256 摘要；旋转式刷新，旧 token 即刻作废
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash    TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name   TEXT NOT NULL,
  expires_at    BIGINT NOT NULL,
  created_at    BIGINT NOT NULL,
  last_seen_at  BIGINT NOT NULL,
  revoked       BOOLEAN NOT NULL DEFAULT FALSE,
  -- 旋转链路：refresh 时旧行标记 revoked 并记录 replaced_by，用于重放检测
  replaced_by   TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);

-- 邮箱验证码（注册激活 / 重发），只存哈希，限次防爆破
CREATE TABLE IF NOT EXISTS email_codes (
  email       TEXT NOT NULL,
  purpose     TEXT NOT NULL,
  code_hash   TEXT NOT NULL,
  expires_at  BIGINT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (email, purpose)
);

-- OAuth 授权过程态：state 防 CSRF；otc 为回调后 Web 端一次性兑换码
CREATE TABLE IF NOT EXISTS oauth_flows (
  state       TEXT PRIMARY KEY,
  provider    TEXT NOT NULL,
  otc_hash    TEXT,
  user_id     TEXT,
  expires_at  BIGINT NOT NULL,
  consumed    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  BIGINT NOT NULL
);

-- 用户名下的桌面设备：deviceToken 只存哈希，Daemon 出站 WSS 凭它接入
CREATE TABLE IF NOT EXISTS devices (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name      TEXT NOT NULL,
  platform         TEXT NOT NULL,
  device_token_hash TEXT NOT NULL UNIQUE,
  created_at       BIGINT NOT NULL,
  last_online_at   BIGINT
);
CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);

-- 移动端离线推送渠道（审批挂起且无客户端在线时触发 Webhook）
CREATE TABLE IF NOT EXISTS push_settings (
  user_id          TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  bark_key         TEXT,
  telegram_chat_id TEXT,
  feishu_webhook   TEXT,
  updated_at       BIGINT NOT NULL
);