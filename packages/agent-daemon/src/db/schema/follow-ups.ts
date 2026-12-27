import type Database from "better-sqlite3";

export const followUpTables = `
      CREATE TABLE IF NOT EXISTS task_followups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        expert_id TEXT,
        attachment_ids TEXT NOT NULL DEFAULT '[]',
        model_choice TEXT,
        prompt_context TEXT,
        sort_order INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_task_followups_task ON task_followups(task_id, id);
`;

export function migrateFollowUps(db: Database.Database) {
  // 迁移：追问队列支持移动端置顶（独立排序键，旧记录回落到自增 id）
  const followUpCols = db.prepare("PRAGMA table_info(task_followups)").all() as { name: string }[];
  if (followUpCols.length > 0 && !followUpCols.some((c) => c.name === "prompt_context")) {
    db.exec("ALTER TABLE task_followups ADD COLUMN prompt_context TEXT");
  }
  if (!followUpCols.some(c => c.name === "last_error")) {
    db.exec("ALTER TABLE task_followups ADD COLUMN last_error TEXT");
  }
  if (followUpCols.length > 0 && !followUpCols.some((c) => c.name === "sort_order")) {
    db.exec("ALTER TABLE task_followups ADD COLUMN sort_order INTEGER");
    db.exec("UPDATE task_followups SET sort_order = id WHERE sort_order IS NULL");
  }
}
