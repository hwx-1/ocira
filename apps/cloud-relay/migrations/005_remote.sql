-- MyAgent Cloud Relay — 远程操作（设备中继）schema（005）
-- 形态对齐 Codex / Qoder 手机版：桌面宿主注册 → 一次性限时配对码 → 同账号客户端兑换 → 按配对 id 转发密文。
-- 注意：004 曾把「设备」概念整体下线（云端只做账号 / 计费 / 模型网关）。
-- 远程操作需要一条宿主 ↔ 客户端的转发链路，因此这里重新引入最小的「宿主 + 配对」两张表：
-- 中继只存凭证哈希与配对关系，从不接触任何明文业务数据（帧由两端用配对链接里的密钥端到端加密）。

CREATE TABLE IF NOT EXISTS remote_hosts (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name      TEXT NOT NULL,
  platform         TEXT NOT NULL,
  -- 宿主接入中继的长期凭证，只存 SHA-256 摘要
  host_token_hash  TEXT NOT NULL UNIQUE,
  created_at       BIGINT NOT NULL,
  last_online_at   BIGINT
);
CREATE INDEX IF NOT EXISTS idx_remote_hosts_user ON remote_hosts(user_id);

CREATE TABLE IF NOT EXISTS remote_pairings (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id           TEXT NOT NULL REFERENCES remote_hosts(id) ON DELETE CASCADE,
  client_name       TEXT NOT NULL DEFAULT '',
  -- 一次性配对码摘要（兑换后即作废）
  code_hash         TEXT,
  -- 客户端接入中继的长期凭证，只存 SHA-256 摘要
  client_token_hash TEXT UNIQUE,
  -- 配对码试错次数：超过上限即作废，防爆破
  attempts          INTEGER NOT NULL DEFAULT 0,
  created_at        BIGINT NOT NULL,
  expires_at        BIGINT NOT NULL,
  paired_at         BIGINT,
  revoked           BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS idx_remote_pairings_user ON remote_pairings(user_id);
CREATE INDEX IF NOT EXISTS idx_remote_pairings_host ON remote_pairings(host_id);
