import type Database from "better-sqlite3";

export const botRunTables = `
      CREATE TABLE IF NOT EXISTS bot_runs (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        scheduled_key TEXT,
        scheduled_at INTEGER,
        scheduled_timezone TEXT,
        delivery_id TEXT,
        event_name TEXT,
        task_id TEXT,
        worker_id TEXT,
        project_path TEXT,
        prompt TEXT NOT NULL,
        result TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_runs_bot ON bot_runs(bot_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bot_runs_automation ON bot_runs(automation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bot_runs_task ON bot_runs(task_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_runs_schedule
        ON bot_runs(automation_id, scheduled_key) WHERE scheduled_key IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_runs_delivery
        ON bot_runs(automation_id, delivery_id) WHERE delivery_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS bot_run_receipts (
        id INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES bot_runs(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL UNIQUE,
        checkpoint TEXT NOT NULL,
        decision TEXT CHECK(decision IN ('accepted', 'returned')),
        decided_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_bot_run_receipts_run ON bot_run_receipts(run_id, id DESC);
`;

export function migrateBotRuns(db: Database.Database) {
  const botRunCols = db.prepare("PRAGMA table_info(bot_runs)").all() as { name: string }[];
  if (!botRunCols.some(c => c.name === "scheduled_at")) db.exec("ALTER TABLE bot_runs ADD COLUMN scheduled_at INTEGER");
}
