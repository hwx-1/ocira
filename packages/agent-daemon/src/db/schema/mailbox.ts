import type Database from "better-sqlite3";

export const mailboxTables = `
      CREATE TABLE IF NOT EXISTS mailbox_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        worker_id TEXT,
        to_addr TEXT NOT NULL,
        type TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        priority INTEGER NOT NULL DEFAULT 0,
        delivery TEXT NOT NULL DEFAULT 'queue',
        reply_to INTEGER,
        request_id TEXT,
        state TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        handled_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_mailbox_to ON mailbox_messages(to_addr, id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_mailbox_request ON mailbox_messages(to_addr, request_id) WHERE request_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS group_requests (
        mail_id INTEGER PRIMARY KEY REFERENCES mailbox_messages(id) ON DELETE CASCADE,
        request_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK(kind IN ('question','handoff')),
        state TEXT NOT NULL CHECK(state IN ('ready','awaiting_delivery','proposed','running','finished','blocked','cancelled')),
        group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        owner TEXT NOT NULL,
        project TEXT NOT NULL,
        source_message_id INTEGER,
        source_bot_id TEXT NOT NULL,
        source_task_id TEXT NOT NULL,
        source_worker_id TEXT NOT NULL,
        source_attempt_id TEXT NOT NULL REFERENCES task_attempts(id) ON DELETE CASCADE,
        target_bot_id TEXT NOT NULL,
        target_task_id TEXT UNIQUE,
        target_worker_id TEXT UNIQUE,
        gate_id TEXT UNIQUE,
        commit_sha TEXT,
        contract TEXT NOT NULL,
        reply_mail_id INTEGER UNIQUE,
        consumed_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_group_requests_source ON group_requests(source_attempt_id, state);
      CREATE INDEX IF NOT EXISTS idx_group_requests_parent ON group_requests(source_task_id);
`;

export function migrateMailbox(db: Database.Database) {
  // 迁移：邮箱幂等键从全局 request_id 改为「收件地址 + request_id」（群组地址一次投递多个收件人）
  db.exec("DROP INDEX IF EXISTS idx_mailbox_request");
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_mailbox_request ON mailbox_messages(to_addr, request_id) WHERE request_id IS NOT NULL"
  );
}
