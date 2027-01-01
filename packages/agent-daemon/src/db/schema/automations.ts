import type Database from "better-sqlite3";

export const automationTables = `
      CREATE TABLE IF NOT EXISTS bot_automations (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        trigger_type TEXT NOT NULL,
        project_path TEXT,
        group_id TEXT,
        isolation TEXT NOT NULL DEFAULT 'local',
        schedule TEXT,
        timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_run_status TEXT,
        webhook_token TEXT UNIQUE,
        webhook_signing_key TEXT,
        webhook_filter TEXT NOT NULL DEFAULT '{}',
        require_signature INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_automations_bot ON bot_automations(bot_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_bot_automations_due ON bot_automations(enabled, trigger_type, next_run_at);
`;

export function migrateAutomationSchedule(db: Database.Database) {
  const autoCols = db.prepare("PRAGMA table_info(bot_automations)").all() as { name: string }[];
  if (!autoCols.some((c) => c.name === "precheck_command")) {
    db.exec("ALTER TABLE bot_automations ADD COLUMN precheck_command TEXT");
  }
  if (!autoCols.some((c) => c.name === "precheck_timeout_sec")) {
    db.exec("ALTER TABLE bot_automations ADD COLUMN precheck_timeout_sec INTEGER NOT NULL DEFAULT 60");
  }
  if (!autoCols.some((c) => c.name === "run_at")) {
    db.exec("ALTER TABLE bot_automations ADD COLUMN run_at INTEGER");
  }
}

export function migrateAutomationGroup(db: Database.Database) {
  const automationCols = db.prepare("PRAGMA table_info(bot_automations)").all() as { name: string }[];
  if (!automationCols.some((c) => c.name === "group_id")) {
    db.exec("ALTER TABLE bot_automations ADD COLUMN group_id TEXT");
  }
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at INTEGER NOT NULL
  );`);
  // 一次性迁移：非 GitHub PR Check 的历史默认 worktree 自动化切到直连本地，保留后续显式选择。
  const migratedLocalAutomations = db
    .prepare("SELECT 1 FROM schema_migrations WHERE name = 'local_first_automations_v1'")
    .get();
  if (!migratedLocalAutomations) {
    db.prepare(
      `UPDATE bot_automations SET isolation = 'local', updated_at = ?
       WHERE isolation = 'worktree'
         AND (NOT json_valid(webhook_filter) OR json_extract(webhook_filter, '$.gitHubCheck') IS NULL)`
    ).run(Date.now());
    db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES ('local_first_automations_v1', ?)").run(Date.now());
  }
}
