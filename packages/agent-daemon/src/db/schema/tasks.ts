import type Database from "better-sqlite3";

export const taskTables = `
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        prompt TEXT NOT NULL DEFAULT '',
        workspace_path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        event_json TEXT NOT NULL,
        recalled_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_attempts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        instruction_id INTEGER,
        status TEXT NOT NULL DEFAULT 'running',
        intent TEXT,
        receipt_seq INTEGER,
        operation_id TEXT UNIQUE,
        receipt_json TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_live_attempt ON task_attempts(task_id) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS idx_attempt_history ON task_attempts(task_id, round);
      CREATE TABLE IF NOT EXISTS task_file_operations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        attempt_id TEXT NOT NULL REFERENCES task_attempts(id) ON DELETE CASCADE,
        approval_id TEXT UNIQUE,
        target_key TEXT NOT NULL,
        before_version TEXT,
        after_version TEXT,
        transition_order INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL CHECK (state IN ('requested','approved','denied','writing','applied','conflict','failed')),
        reason TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_attempt_file_operations ON task_file_operations(attempt_id,id);
      CREATE TABLE IF NOT EXISTS task_checkpoints (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        attempt_id TEXT NOT NULL UNIQUE REFERENCES task_attempts(id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        total INTEGER NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        verified INTEGER NOT NULL DEFAULT 0,
        possible_changes INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(task_id, round)
      );
      CREATE TABLE IF NOT EXISTS worktree_applications (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL UNIQUE,
        request TEXT NOT NULL,
        result TEXT,
        receipt_seq INTEGER
      );
      CREATE TABLE IF NOT EXISTS task_event_watermarks (
        task_id TEXT PRIMARY KEY,
        pruned_to INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_rounds (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        execution TEXT NOT NULL,
        PRIMARY KEY (task_id, round)
      );

      CREATE TABLE IF NOT EXISTS task_transcript (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_summary TEXT,
        status TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_task_transcript_task ON task_transcript(task_id, round, id);
      CREATE INDEX IF NOT EXISTS idx_task_transcript_time ON task_transcript(task_id, created_at DESC) WHERE content <> '';

      CREATE TABLE IF NOT EXISTS task_vision (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        summary TEXT NOT NULL,
        attachment_ids TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, round)
      );

      CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, seq);
      CREATE INDEX IF NOT EXISTS idx_task_events_delegation
        ON task_events(task_id, CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.boardTaskId') END, seq)
        WHERE CASE WHEN json_valid(event_json) THEN
          (json_extract(event_json, '$.type') GLOB 'ephemeral.task_*' OR json_extract(event_json, '$.type') = 'ephemeral.progress') ELSE 0 END;
`;

export function migrateTaskExecution(db: Database.Database) {
  const eventCols = db.prepare("PRAGMA table_info(task_events)").all() as { name: string }[];
  if (!eventCols.some(c => c.name === "recalled_at")) {
    db.exec("ALTER TABLE task_events ADD COLUMN recalled_at INTEGER");
  }
  // 迁移：tasks 补充 worktree 隔离与续跑轮次字段
  const taskCols = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
  if (!taskCols.some((c) => c.name === "isolation")) {
    db.exec(`
        ALTER TABLE tasks ADD COLUMN isolation TEXT NOT NULL DEFAULT 'local';
        ALTER TABLE tasks ADD COLUMN worktree_path TEXT;
        ALTER TABLE tasks ADD COLUMN branch_name TEXT;
        ALTER TABLE tasks ADD COLUMN base_ref TEXT;
        ALTER TABLE tasks ADD COLUMN worktree_state TEXT;
        ALTER TABLE tasks ADD COLUMN round INTEGER NOT NULL DEFAULT 1;
      `);
  }

  // 迁移：tasks 补充共享队列字段（优先级 / 认领者 / 父任务 / 认领模式）
  if (!taskCols.some((c) => c.name === "claimed_by")) {
    db.exec(`
        ALTER TABLE tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE tasks ADD COLUMN claimed_by TEXT;
        ALTER TABLE tasks ADD COLUMN parent_task_id TEXT;
        ALTER TABLE tasks ADD COLUMN claim_mode TEXT NOT NULL DEFAULT 'auto';
      `);
  }
  // 迁移：本地任务认领租约字段（租约令牌 / 过期时间 / 单调 fencing epoch）
  if (!taskCols.some((c) => c.name === "lease_token")) {
    db.exec(`
        ALTER TABLE tasks ADD COLUMN lease_token TEXT;
        ALTER TABLE tasks ADD COLUMN lease_expires_at INTEGER;
        ALTER TABLE tasks ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 0;
      `);
  }
  // 迁移：定向派发的子任务需持久化指定专家，派发泵启动时才能按指定专家执行
  if (!taskCols.some((c) => c.name === "expert_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN expert_id TEXT");
  }
  // 迁移：任务图片附件引用（JSON 数组字符串）
  if (!taskCols.some((c) => c.name === "attachment_ids")) {
    db.exec("ALTER TABLE tasks ADD COLUMN attachment_ids TEXT");
  }
  // 迁移：群聊派发的任务归属（群 id + 执行机器人 id）
  if (!taskCols.some((c) => c.name === "group_id")) {
    db.exec(`
        ALTER TABLE tasks ADD COLUMN group_id TEXT;
        ALTER TABLE tasks ADD COLUMN bot_id TEXT;
      `);
  }
  if (!taskCols.some((c) => c.name === "group_thread_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN group_thread_id TEXT");
  }
  db.exec("UPDATE tasks SET group_thread_id = 'gth_' || group_id WHERE group_id IS NOT NULL AND group_thread_id IS NULL");
}

export function migrateTaskArchive(db: Database.Database) {
  const taskCols = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
  // 迁移：归档（任务 / 对话会话）
  if (!taskCols.some((c) => c.name === "archived_at")) {
    db.exec("ALTER TABLE tasks ADD COLUMN archived_at INTEGER");
  }
}

export function migrateTaskOptions(db: Database.Database) {
  const taskCols = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
  // 迁移：多根工作区（附加根 JSON 数组，NULL = 单根）
  if (!taskCols.some((c) => c.name === "extra_roots")) {
    db.exec("ALTER TABLE tasks ADD COLUMN extra_roots TEXT");
  }
  // 迁移：任务归属 worker（worker 为一等实体，task 退化为执行记录 / 轮次载体）
  if (!taskCols.some((c) => c.name === "worker_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN worker_id TEXT");
  }
  // 迁移：移动端展示标题与执行前计划批准开关（原始 prompt 永不被标题覆盖）
  if (!taskCols.some((c) => c.name === "title")) {
    db.exec("ALTER TABLE tasks ADD COLUMN title TEXT");
  }
  if (!taskCols.some((c) => c.name === "require_plan_approval")) {
    db.exec("ALTER TABLE tasks ADD COLUMN require_plan_approval INTEGER NOT NULL DEFAULT 0");
  }
  if (!taskCols.some((c) => c.name === "untrusted_event")) {
    db.exec("ALTER TABLE tasks ADD COLUMN untrusted_event INTEGER NOT NULL DEFAULT 0");
  }
}
