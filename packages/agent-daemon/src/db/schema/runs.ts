import type Database from "better-sqlite3";

export const runTables = `
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        objective TEXT NOT NULL,
        project_path TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS run_candidate_manifests (
        task_id TEXT PRIMARY KEY,
        run_task_id TEXT NOT NULL,
        manifest TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS run_tasks (
        contract_json TEXT,
        baseline_json TEXT,
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        spec TEXT NOT NULL,
        deps TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        expert_id TEXT,
        preferred_model_id TEXT,
        worker_id TEXT,
        task_id TEXT,
        retry_of TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        result TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_run_tasks_run ON run_tasks(run_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_run_tasks_retry ON run_tasks(retry_of);
`;

export function migrateRuns(db: Database.Database) {
  // 迁移：Run / RunTask 补齐项目目录与指定专家（二期 DAG）
  const runCols = db.prepare("PRAGMA table_info(runs)").all() as { name: string }[];
  if (runCols.length > 0 && !runCols.some((c) => c.name === "project_path")) {
    db.exec("ALTER TABLE runs ADD COLUMN project_path TEXT");
  }
  const runTaskCols = db.prepare("PRAGMA table_info(run_tasks)").all() as { name: string }[];
  for (const column of ["contract_json", "baseline_json"]) {
    if (runTaskCols.length > 0 && !runTaskCols.some(c => c.name === column)) {
      db.exec("ALTER TABLE run_tasks ADD COLUMN " + column + " TEXT");
    }
  }
  if (runTaskCols.length > 0 && !runTaskCols.some((c) => c.name === "expert_id")) {
    db.exec("ALTER TABLE run_tasks ADD COLUMN expert_id TEXT");
  }
  if (runTaskCols.length > 0 && !runTaskCols.some((c) => c.name === "preferred_model_id")) {
    db.exec("ALTER TABLE run_tasks ADD COLUMN preferred_model_id TEXT");
  }
}
