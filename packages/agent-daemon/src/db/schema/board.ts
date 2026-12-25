export const boardTables = `
      CREATE TABLE IF NOT EXISTS group_board_tasks (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        title TEXT NOT NULL,
        instruction TEXT NOT NULL,
        publisher TEXT NOT NULL DEFAULT 'user',
        status TEXT NOT NULL DEFAULT 'open',
        claimed_by_bot_id TEXT,
        task_id TEXT,
        progress TEXT NOT NULL DEFAULT '[]',
        output TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_group_board_tasks_group ON group_board_tasks(group_id, created_at);

      CREATE TABLE IF NOT EXISTS decision_gates (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        task_id TEXT,
        board_task_id TEXT,
        bot_id TEXT,
        question TEXT NOT NULL,
        options TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        selected_option TEXT,
        note TEXT,
        resolved_by TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_decision_gates_group ON decision_gates(group_id, created_at);
`;
