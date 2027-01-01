import type Database from "better-sqlite3";
import { usageSourceOf } from "../usage.js";

export const usageTables = `
      CREATE TABLE IF NOT EXISTS usage_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trace_id TEXT NOT NULL,
        expert_id TEXT NOT NULL,
        logical_model_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        is_success INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
`;

export const toolCallTables = `
      CREATE TABLE IF NOT EXISTS tool_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        attempt_id TEXT,
        tool_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tool_calls_task ON tool_calls(task_id, id);
`;

export function migrateUsage(db: Database.Database) {
  // 极旧/受损副本可能只有 id/trace_id；逐列补齐，避免 models.snapshot 的用量查询令 Daemon 启动崩溃。
  // 旧行没有的计量字段使用 0/unknown，不虚构 token 或费用。
  const usageCols = new Set(
    (db.prepare("PRAGMA table_info(usage_logs)").all() as { name: string }[]).map((column) => column.name)
  );
  const usageMigrations: Array<[string, string]> = [
    ["expert_id", "TEXT NOT NULL DEFAULT 'legacy'"],
    ["logical_model_id", "TEXT NOT NULL DEFAULT 'unknown'"],
    ["endpoint_id", "TEXT NOT NULL DEFAULT 'legacy'"],
    ["input_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["cached_input_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["output_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["latency_ms", "INTEGER NOT NULL DEFAULT 0"],
    ["is_success", "INTEGER NOT NULL DEFAULT 1"],
    ["created_at", "INTEGER NOT NULL DEFAULT 0"],
    ["source", "TEXT"]
  ];
  const sourceWasMissing = !usageCols.has("source");
  for (const [name, declaration] of usageMigrations) {
    if (usageCols.has(name)) continue;
    db.exec(`ALTER TABLE usage_logs ADD COLUMN ${name} ${declaration}`);
    usageCols.add(name);
  }
  if (sourceWasMissing) {
    const rows = db.prepare("SELECT id, trace_id FROM usage_logs WHERE source IS NULL").all() as { id: number; trace_id: string }[];
    const update = db.prepare("UPDATE usage_logs SET source = ? WHERE id = ?");
    for (const row of rows) update.run(usageSourceOf(row.trace_id), row.id);
  }
}
