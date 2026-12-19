-- MyAgent Cloud Relay — 离线远控指令邮箱 + 跨宿主分布式共享任务队列与租约机制（012）
-- 兼容 Supabase Postgres 与本地 PGlite，零 Supabase 专属扩展。

-- ---------- 1. 宿主心跳与容量元数据（支持无配对多机在线感知与调度匹配） ----------
ALTER TABLE remote_hosts ADD COLUMN IF NOT EXISTS sandbox_backend TEXT NOT NULL DEFAULT 'none';
ALTER TABLE remote_hosts ADD COLUMN IF NOT EXISTS sandbox_confined BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE remote_hosts ADD COLUMN IF NOT EXISTS max_concurrent_tasks INTEGER NOT NULL DEFAULT 3;
ALTER TABLE remote_hosts ADD COLUMN IF NOT EXISTS active_tasks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE remote_hosts ADD COLUMN IF NOT EXISTS capabilities_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE remote_hosts ADD COLUMN IF NOT EXISTS workspaces_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE remote_hosts ADD COLUMN IF NOT EXISTS heartbeat_at BIGINT;

-- ---------- 2. 离线远控指令邮箱（桌面宿主离线时持久排队，恢复在线自动投递执行） ----------
CREATE TABLE IF NOT EXISTS remote_offline_commands (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id              TEXT NOT NULL REFERENCES remote_hosts(id) ON DELETE CASCADE,
  pairing_id           TEXT,
  client_command_id    TEXT,
  action_type          TEXT NOT NULL,
  target_task_id       TEXT,
  payload_json         TEXT,
  sealed_envelope_json TEXT,
  status               TEXT NOT NULL DEFAULT 'pending',
  result_json          TEXT,
  error_message        TEXT,
  created_at           BIGINT NOT NULL,
  updated_at           BIGINT NOT NULL,
  expires_at           BIGINT NOT NULL,
  dispatched_at        BIGINT,
  completed_at         BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_offline_commands_idempotency
  ON remote_offline_commands(user_id, host_id, client_command_id)
  WHERE client_command_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_offline_commands_host_status
  ON remote_offline_commands(host_id, status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_offline_commands_user_created
  ON remote_offline_commands(user_id, created_at DESC);

-- ---------- 3. 跨宿主分布式共享任务队列（带租约 TTL + 单调 fencing epoch + 自动故障转移） ----------
CREATE TABLE IF NOT EXISTS distributed_tasks (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  prompt                TEXT NOT NULL,
  workspace_hint        TEXT,
  required_capabilities TEXT NOT NULL DEFAULT '[]',
  target_host_id        TEXT,
  priority              INTEGER NOT NULL DEFAULT 0,
  claim_mode            TEXT NOT NULL DEFAULT 'auto',
  expert_id             TEXT,
  parent_task_id        TEXT,
  idempotency_key       TEXT,
  status                TEXT NOT NULL DEFAULT 'queued',
  lease_owner_host_id   TEXT,
  lease_token_hash      TEXT,
  lease_epoch           INTEGER NOT NULL DEFAULT 0,
  lease_expires_at      BIGINT,
  attempt               INTEGER NOT NULL DEFAULT 0,
  max_attempts          INTEGER NOT NULL DEFAULT 3,
  local_task_id         TEXT,
  result_summary        TEXT,
  error_message         TEXT,
  metadata_json         TEXT,
  created_at            BIGINT NOT NULL,
  updated_at            BIGINT NOT NULL,
  started_at            BIGINT,
  finished_at           BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_distributed_tasks_idempotency
  ON distributed_tasks(user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_distributed_tasks_user_status_priority
  ON distributed_tasks(user_id, status, priority DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_distributed_tasks_lease_expiry
  ON distributed_tasks(status, lease_expires_at)
  WHERE status IN ('leased', 'running');
