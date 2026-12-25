import type Database from "better-sqlite3";
import { createPluginMigrationBackup } from "../../plugin-registry/backup.js";

export const pluginTables = `
      CREATE TABLE IF NOT EXISTS plugins (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '0.0.0',
        description TEXT NOT NULL DEFAULT '',
        expert_ids TEXT NOT NULL DEFAULT '[]',
        files TEXT NOT NULL DEFAULT '[]',
        source TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
`;

/** Back up a pre-v2 database before WAL or any schema writes. */
export function backupBeforePluginMigration(db: Database.Database, dbPath: string, homeDir: string) {
  const pluginTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='plugin_v2_records'").get();
  if (!pluginTable) {
    const backup = createPluginMigrationBackup({ dbPath, homeDir });
    if (backup) console.log("[Plugins] 首次迁移前已备份数据库");
  }
}

export function migratePlugins(db: Database.Database) {
  // 迁移：插件启用开关
  const pluginCols = db.prepare("PRAGMA table_info(plugins)").all() as { name: string }[];
  if (!pluginCols.some((c) => c.name === "enabled")) {
    db.exec("ALTER TABLE plugins ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1");
  }
}
