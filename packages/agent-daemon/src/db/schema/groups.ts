import type Database from "better-sqlite3";

export const groupTables = `
      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        project_path TEXT NOT NULL,
        isolation TEXT NOT NULL DEFAULT 'worktree',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_plans (
        source_id INTEGER PRIMARY KEY,
        group_id TEXT NOT NULL,
        coordinator_id TEXT NOT NULL,
        state TEXT NOT NULL,
        review_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_group_plans ON group_plans(group_id,source_id);
      CREATE TABLE IF NOT EXISTS group_members (
        group_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (group_id, bot_id)
      );

      CREATE TABLE IF NOT EXISTS group_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        bot_id TEXT,
        kind TEXT NOT NULL DEFAULT 'text',
        content TEXT NOT NULL,
        task_id TEXT,
        meta TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_group_messages_group ON group_messages(group_id, id);

      CREATE TABLE IF NOT EXISTS group_handoffs (
        group_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        entries TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_group_public_results ON group_messages(group_id,id) WHERE kind = 'result';
      CREATE INDEX IF NOT EXISTS idx_group_dialogue ON group_messages(group_id,id) WHERE kind IN ('text','result');
`;

export function migrateGroups(db: Database.Database) {
  const groupCols = db.prepare("PRAGMA table_info(groups)").all() as { name: string }[];
  if (!groupCols.some(c => c.name === "coordinator_id")) {
    db.exec("ALTER TABLE groups ADD COLUMN coordinator_id TEXT");
  }
  if (!groupCols.some((c) => c.name === "group_soul")) {
    db.exec("ALTER TABLE groups ADD COLUMN group_soul TEXT NOT NULL DEFAULT ''");
  }
}
