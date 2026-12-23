-- 手机号验证码注册/登录 + 桌面端 Web 统一浏览器授权流
-- 兼容 Supabase 云 Postgres 与本地内嵌 PGlite

-- 允许纯手机号注册的用户不绑定邮箱
ALTER TABLE users ALTER COLUMN email DROP NOT NULL;

ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_unique ON users(phone) WHERE phone IS NOT NULL;

-- 手机号短信验证码（免密登录 / 自动注册），只存哈希，限次防爆破
CREATE TABLE IF NOT EXISTS phone_codes (
  phone       TEXT NOT NULL,
  purpose     TEXT NOT NULL,
  code_hash   TEXT NOT NULL,
  expires_at  BIGINT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (phone, purpose)
);

-- 桌面端 Codex 式浏览器统一登录（Web /login?desktop_flow=... 完成后回传桌面端）
CREATE TABLE IF NOT EXISTS desktop_web_flows (
  flow_id     TEXT PRIMARY KEY,
  expires_at  BIGINT NOT NULL,
  consumed    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  BIGINT NOT NULL
);
