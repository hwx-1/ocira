-- 007 的缺省开启没有对应偏好行，不能据此推断同意。只继承实际保存过的选择。
ALTER TABLE chat_prefs ALTER COLUMN memory_enabled SET DEFAULT FALSE;
ALTER TABLE chat_prefs ADD COLUMN IF NOT EXISTS memory_auto_generate BOOLEAN;
UPDATE chat_prefs SET memory_auto_generate = memory_enabled WHERE memory_auto_generate IS NULL;
ALTER TABLE chat_prefs ALTER COLUMN memory_auto_generate SET DEFAULT FALSE;
ALTER TABLE chat_prefs ALTER COLUMN memory_auto_generate SET NOT NULL;
ALTER TABLE chat_prefs ADD COLUMN IF NOT EXISTS memory_revision BIGINT NOT NULL DEFAULT 0;

-- 只留按账号区分的内容指纹，不保存原文。删除账号时同步清除。
CREATE TABLE IF NOT EXISTS chat_memory_tombstones (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  PRIMARY KEY (user_id, fingerprint)
);

-- 浏览器和手机只能走带身份校验的中继，不开放 Supabase REST 直接读写。
REVOKE ALL ON chat_memory_tombstones, chat_prefs, chat_memories FROM PUBLIC;
DO $$
DECLARE client_role TEXT;
BEGIN
  FOR client_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
  LOOP
    EXECUTE format('REVOKE ALL ON chat_memory_tombstones, chat_prefs, chat_memories FROM %I', client_role);
  END LOOP;
END $$;
