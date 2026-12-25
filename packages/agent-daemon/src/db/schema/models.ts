import type Database from "better-sqlite3";

export const modelTables = `
      CREATE TABLE IF NOT EXISTS model_endpoints (
        endpoint_id TEXT PRIMARY KEY,
        logical_model_id TEXT NOT NULL,
        provider_type TEXT NOT NULL,
        base_url TEXT,
        actual_model_name TEXT NOT NULL,
        api_key TEXT NOT NULL,
        weight INTEGER NOT NULL DEFAULT 10,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS logical_models (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        capabilities TEXT NOT NULL,
        context_window INTEGER NOT NULL DEFAULT 128000,
        fallback_ids TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
`;

export function migrateModels(db: Database.Database) {
  // 迁移：老库的 model_endpoints 补充 extra_config 列（Azure/Bedrock 附加凭据 JSON）
  const cols = db.prepare("PRAGMA table_info(model_endpoints)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "extra_config")) {
    db.exec("ALTER TABLE model_endpoints ADD COLUMN extra_config TEXT");
  }
}
