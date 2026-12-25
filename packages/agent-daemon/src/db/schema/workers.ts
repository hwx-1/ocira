import type Database from "better-sqlite3";

export const workerTables = `
      CREATE TABLE IF NOT EXISTS workers (
        id TEXT PRIMARY KEY,
        agent_kind TEXT NOT NULL DEFAULT 'builtin',
        bot_id TEXT,
        group_id TEXT,
        project_path TEXT NOT NULL,
        task_id TEXT,
        worktree_path TEXT,
        branch_name TEXT,
        base_ref TEXT,
        keep_open INTEGER NOT NULL DEFAULT 0,
        paused INTEGER NOT NULL DEFAULT 0,
        terminal_id TEXT,
        released_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_workers_group ON workers(group_id, created_at);

      CREATE TABLE IF NOT EXISTS worker_instructions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        worker_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'user',
        state TEXT NOT NULL DEFAULT 'queued',
        request_id TEXT,
        expert_id TEXT,
        attachment_ids TEXT NOT NULL DEFAULT '[]',
        model_choice TEXT,
        round INTEGER,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        overridden_by TEXT,
        overridden_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_worker_instructions_worker ON worker_instructions(worker_id, id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_instructions_request ON worker_instructions(worker_id, request_id) WHERE request_id IS NOT NULL;
`;

export const workerAuditTables = `
      CREATE TABLE IF NOT EXISTS worker_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        worker_id TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT 'user',
        original_instruction_id INTEGER,
        original_prompt TEXT,
        new_prompt TEXT,
        reason TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_worker_audit_worker ON worker_audit(worker_id, id);
`;

export function migrateWorkers(db: Database.Database) {
  // 迁移：老库补齐 worker 队列暂停标记（interrupt 之后保留排队指令）
  const workerCols = db.prepare("PRAGMA table_info(workers)").all() as { name: string }[];
  if (workerCols.length > 0 && !workerCols.some((c) => c.name === "paused")) {
    db.exec("ALTER TABLE workers ADD COLUMN paused INTEGER NOT NULL DEFAULT 0");
  }
  // 迁移：worker 补齐 cli 运行时与 DAG 归属字段（二期）
  if (workerCols.length > 0 && !workerCols.some((c) => c.name === "agent")) {
    db.exec("ALTER TABLE workers ADD COLUMN agent TEXT");
  }
  if (workerCols.length > 0 && !workerCols.some((c) => c.name === "run_id")) {
    db.exec(`
        ALTER TABLE workers ADD COLUMN run_id TEXT;
        ALTER TABLE workers ADD COLUMN run_task_id TEXT;
      `);
  }
}
