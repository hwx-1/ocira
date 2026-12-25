export const jobTables = `
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        command TEXT NOT NULL,
        pid INTEGER,
        status TEXT NOT NULL DEFAULT 'running',
        exit_code INTEGER,
        log_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
`;
