import type Database from "better-sqlite3";

export const webhookTables = `
      CREATE TABLE IF NOT EXISTS github_check_sources (
        run_id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        task_id TEXT UNIQUE REFERENCES tasks(id) ON DELETE SET NULL,
        superseded INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_webhook_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        automation_id TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        request_hash TEXT,
        content_hash TEXT,
        run_id TEXT,
        status TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        UNIQUE(automation_id, delivery_id)
      );
`;

export function migrateWebhooks(db: Database.Database) {
  // Webhook 请求指纹是 R1 后加列：已建表的旧库必须 ALTER，不能只依赖 CREATE TABLE IF NOT EXISTS。
  const deliveryCols = db.prepare("PRAGMA table_info(bot_webhook_deliveries)").all() as { name: string }[];
  if (deliveryCols.length > 0 && !deliveryCols.some((c) => c.name === "request_hash")) {
    db.exec("ALTER TABLE bot_webhook_deliveries ADD COLUMN request_hash TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_bot_webhook_request ON bot_webhook_deliveries(automation_id, request_hash)");
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_check_delivery
      ON bot_webhook_deliveries(automation_id, request_hash) WHERE status='github-check'`);
}
