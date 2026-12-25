export const attachmentTables = `
      CREATE TABLE IF NOT EXISTS task_artifacts (
        task_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        attachment_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, attachment_id)
      );

      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        file_path TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
`;
