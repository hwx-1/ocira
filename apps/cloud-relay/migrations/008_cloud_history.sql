-- 三端云端历史：资料、设备、会话幂等、任务完整事件与私有附件
-- 兼容 007 及更早数据；不删除旧列，不使用 Supabase 专属扩展。

-- ---------- 用户资料 ----------
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_object_key TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_updated_at BIGINT;

-- 每账号下的桌面安装身份；installation_id 由 Daemon 首次启动生成。
CREATE TABLE IF NOT EXISTS cloud_devices (
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  installation_id TEXT NOT NULL,
  device_name     TEXT NOT NULL DEFAULT '',
  platform        TEXT NOT NULL DEFAULT '',
  app_version     TEXT NOT NULL DEFAULT '',
  last_seen_at    BIGINT NOT NULL,
  created_at      BIGINT NOT NULL,
  PRIMARY KEY (user_id, installation_id)
);

-- ---------- 普通对话：来源、归档、删除与稳定消息键 ----------
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS device_id TEXT NOT NULL DEFAULT '';
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS local_id TEXT;
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'cloud';
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS archived_at BIGINT;
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS deleted_at BIGINT;
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS last_message_at BIGINT;
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS updated_by TEXT NOT NULL DEFAULT '';

ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS device_id TEXT NOT NULL DEFAULT '';
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS message_key TEXT;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS attachment_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS client_message_id TEXT;

-- 旧消息以原 id 作为稳定键；只填空值，允许历史 NULL 在新写入时由服务层补齐。
UPDATE chat_messages SET message_key = id WHERE message_key IS NULL;
UPDATE chat_conversations SET last_message_at = updated_at WHERE last_message_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_conversations_device_local
  ON chat_conversations(user_id, device_id, local_id)
  WHERE local_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_key
  ON chat_messages(conversation_id, message_key)
  WHERE message_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_conversations_user_active
  ON chat_conversations(user_id, deleted_at, archived_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_messages_cursor
  ON chat_messages(conversation_id, created_at, id);

-- 删除墓碑：云端保留轻量标记，防止离线设备全量扫描后复活旧会话/任务。
CREATE TABLE IF NOT EXISTS cloud_sync_tombstones (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id    TEXT NOT NULL,
  entity_type  TEXT NOT NULL,
  local_id     TEXT NOT NULL,
  deleted_at   BIGINT NOT NULL,
  PRIMARY KEY (user_id, device_id, entity_type, local_id)
);

-- ---------- 私有附件（对象本体在 OSS / 开发本地私有目录） ----------
CREATE TABLE IF NOT EXISTS cloud_attachments (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id       TEXT NOT NULL DEFAULT '',
  local_id        TEXT,
  conversation_id TEXT,
  task_id         TEXT,
  message_key     TEXT,
  kind            TEXT NOT NULL,
  object_key      TEXT NOT NULL,
  original_name   TEXT NOT NULL DEFAULT '',
  mime_type       TEXT NOT NULL,
  size            BIGINT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'ready',
  created_at      BIGINT NOT NULL,
  updated_at      BIGINT NOT NULL,
  UNIQUE (object_key),
  UNIQUE (user_id, device_id, local_id)
);
CREATE INDEX IF NOT EXISTS idx_cloud_attachments_user ON cloud_attachments(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cloud_attachments_conversation ON cloud_attachments(conversation_id);

-- ---------- 任务主记录：复合身份 = 账号 + 安装 + 本地任务 id ----------
CREATE TABLE IF NOT EXISTS cloud_tasks (
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id           TEXT NOT NULL,
  task_id             TEXT NOT NULL,
  prompt              TEXT NOT NULL DEFAULT '',
  title               TEXT,
  workspace_path      TEXT NOT NULL DEFAULT '',
  workspace_name      TEXT NOT NULL DEFAULT '',
  status              TEXT NOT NULL,
  isolation           TEXT NOT NULL DEFAULT 'local',
  worktree_path       TEXT,
  branch_name         TEXT,
  base_ref            TEXT,
  worktree_state      TEXT,
  round               INTEGER NOT NULL DEFAULT 0,
  priority            INTEGER NOT NULL DEFAULT 0,
  claimed_by          TEXT,
  parent_task_id      TEXT,
  claim_mode          TEXT NOT NULL DEFAULT 'auto',
  expert_id           TEXT,
  group_id            TEXT,
  bot_id              TEXT,
  worker_id           TEXT,
  attachment_ids      TEXT NOT NULL DEFAULT '[]',
  extra_roots         TEXT NOT NULL DEFAULT '[]',
  require_plan_approval BOOLEAN NOT NULL DEFAULT FALSE,
  archived_at         BIGINT,
  deleted_at          BIGINT,
  local_created_at    BIGINT NOT NULL,
  local_updated_at    BIGINT NOT NULL,
  synced_at           BIGINT NOT NULL,
  PRIMARY KEY (user_id, device_id, task_id)
);
CREATE INDEX IF NOT EXISTS idx_cloud_tasks_list
  ON cloud_tasks(user_id, deleted_at, archived_at, local_created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cloud_tasks_device ON cloud_tasks(user_id, device_id, local_updated_at DESC);

CREATE TABLE IF NOT EXISTS cloud_task_rounds (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  round        INTEGER NOT NULL,
  execution    TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  PRIMARY KEY (user_id, device_id, task_id, round)
);

CREATE TABLE IF NOT EXISTS cloud_task_followups (
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id      TEXT NOT NULL,
  task_id        TEXT NOT NULL,
  local_id       TEXT NOT NULL,
  prompt         TEXT NOT NULL,
  expert_id      TEXT,
  attachment_ids TEXT NOT NULL DEFAULT '[]',
  model_choice   TEXT,
  created_at     BIGINT NOT NULL,
  PRIMARY KEY (user_id, device_id, task_id, local_id)
);

CREATE TABLE IF NOT EXISTS cloud_task_events (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id     TEXT NOT NULL,
  task_id       TEXT NOT NULL,
  seq           BIGINT NOT NULL,
  event_json    TEXT NOT NULL,
  local_created_at BIGINT NOT NULL,
  synced_at     BIGINT NOT NULL,
  PRIMARY KEY (user_id, device_id, task_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_cloud_task_events_task_seq
  ON cloud_task_events(user_id, device_id, task_id, seq);

CREATE TABLE IF NOT EXISTS cloud_task_approvals (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  approval_id  TEXT NOT NULL,
  action_type  TEXT NOT NULL,
  summary      TEXT NOT NULL,
  payload      TEXT NOT NULL DEFAULT '{}',
  status       TEXT NOT NULL,
  resolved_by  TEXT,
  created_at   BIGINT NOT NULL,
  resolved_at  BIGINT,
  PRIMARY KEY (user_id, device_id, approval_id)
);
CREATE INDEX IF NOT EXISTS idx_cloud_task_approvals_task
  ON cloud_task_approvals(user_id, device_id, task_id, created_at);
