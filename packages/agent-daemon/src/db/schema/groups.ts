import { backfillGroupPlanHistory, migrateGroupDeliveryVersion } from "./group-plan-history.js";
import type Database from "better-sqlite3";

export const groupTables = `
      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        project_path TEXT NOT NULL,
        project_paths_json TEXT NOT NULL DEFAULT '[]',
        isolation TEXT NOT NULL DEFAULT 'local',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_threads (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        title TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_group_threads_group ON group_threads(group_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS group_plans (
        source_id INTEGER PRIMARY KEY,
        group_id TEXT NOT NULL,
        thread_id TEXT,
        coordinator_id TEXT NOT NULL,
        state TEXT NOT NULL,
        review_count INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        last_message_id INTEGER,
        pause_reason TEXT,
        restart_scope TEXT,
        review_json TEXT,
        guidance_json TEXT NOT NULL DEFAULT '[]',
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
        thread_id TEXT,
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
  if (!groupCols.some((c) => c.name === "project_paths_json")) {
    db.exec("ALTER TABLE groups ADD COLUMN project_paths_json TEXT NOT NULL DEFAULT '[]'");
  }
  const planCols = db.prepare("PRAGMA table_info(group_plans)").all() as { name: string }[];
  if (!planCols.some((c) => c.name === "guidance_json")) {
    db.exec("ALTER TABLE group_plans ADD COLUMN guidance_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!planCols.some((c) => c.name === "thread_id")) {
    db.exec("ALTER TABLE group_plans ADD COLUMN thread_id TEXT");
  }
  const upgradePlans = !planCols.some(c => c.name === "version");
  for (const [name, type] of [
    ["version", "INTEGER NOT NULL DEFAULT 1"], ["last_message_id", "INTEGER"], ["pause_reason", "TEXT"], ["review_json", "TEXT"],
    ["restart_scope", "TEXT"]
  ]) {
    if (!planCols.some(c => c.name === name)) db.exec("ALTER TABLE group_plans ADD COLUMN " + name + " " + type);
  }
  const msgCols = db.prepare("PRAGMA table_info(group_messages)").all() as { name: string }[];
  if (!msgCols.some((c) => c.name === "thread_id")) {
    db.exec("ALTER TABLE group_messages ADD COLUMN thread_id TEXT");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_group_messages_thread ON group_messages(group_id, thread_id, id);
    CREATE INDEX IF NOT EXISTS idx_group_board_plan_steps ON group_board_tasks(group_id,plan_source,created_at) WHERE plan_source IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_group_plans_thread ON group_plans(group_id, thread_id, source_id);
    INSERT OR IGNORE INTO group_threads (id, group_id, title, is_default, created_at, updated_at)
      SELECT 'gth_' || id, id, '主对话', 1, created_at, updated_at FROM groups;
    UPDATE group_messages SET thread_id = 'gth_' || group_id WHERE thread_id IS NULL;
    UPDATE group_plans SET thread_id = 'gth_' || group_id WHERE thread_id IS NULL;
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);
  // 一次性迁移：历史默认按 worktree 创建的群聊统一切到直连本地（共享当前分支），
  // 迁移完成后保留用户后续显式切回 worktree 的选择。
  const migratedLocalGroups = db
    .prepare("SELECT 1 FROM schema_migrations WHERE name = 'local_first_groups_v1'")
    .get();
  if (!migratedLocalGroups) {
    db.prepare("UPDATE groups SET isolation = 'local', updated_at = ? WHERE isolation = 'worktree'").run(Date.now());
    db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES ('local_first_groups_v1', ?)").run(Date.now());
  }
  migrateGroupDeliveryVersion(db);
  if (upgradePlans) backfillGroupPlanHistory(db);
}
