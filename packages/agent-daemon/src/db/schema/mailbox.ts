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
`;

export function migrateMailbox(db: Database.Database) {
  // 迁移：邮箱幂等键从全局 request_id 改为「收件地址 + request_id」（群组地址一次投递多个收件人）
  db.exec("DROP INDEX IF EXISTS idx_mailbox_request");
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_mailbox_request ON mailbox_messages(to_addr, request_id) WHERE request_id IS NOT NULL"
  );
}
