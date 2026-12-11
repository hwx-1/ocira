-- 手机端对话与记忆：云端落库（会话、消息、记忆、用户偏好）
-- 目标库：Supabase 云 Postgres；本地开发由 PGlite 执行同一份迁移。

-- 会话：标题取首条用户消息前 20 字，updated_at 用于列表排序
CREATE TABLE IF NOT EXISTS chat_conversations (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_conversations_user ON chat_conversations(user_id, updated_at DESC);

-- 消息：只存正文，不存思考过程；model_id 仅用于追溯
CREATE TABLE IF NOT EXISTS chat_messages (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            TEXT NOT NULL,
  content         TEXT NOT NULL,
  model_id        TEXT,
  created_at      BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_conversation ON chat_messages(conversation_id, created_at);

-- 记忆：全局共享池，按时间倒序取前 20 条注入对话
CREATE TABLE IF NOT EXISTS chat_memories (
  id                     TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content                TEXT NOT NULL,
  source_conversation_id TEXT,
  created_at             BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_memories_user ON chat_memories(user_id, created_at DESC);

-- 对话偏好：记忆开关（注入与提炼同时受它控制）
CREATE TABLE IF NOT EXISTS chat_prefs (
  user_id        TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  memory_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at     BIGINT NOT NULL
);
