import type Database from "better-sqlite3";

export function initializeProjectConversations(db: Database.Database) {
  db.exec(`
      CREATE INDEX IF NOT EXISTS idx_chat_sessions_project ON chat_sessions(project_path, id) WHERE group_id IS NULL;
      CREATE INDEX IF NOT EXISTS idx_groups_project ON groups(project_path, id);
      CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_path, id);

      -- Editor migration is local-only. Never join these rows with live chat, plugin or sync data.
      CREATE TABLE IF NOT EXISTS editor_migration_batches (
        id TEXT PRIMARY KEY,
        preview_hash TEXT NOT NULL UNIQUE,
        selection_hash TEXT NOT NULL,
        receipt TEXT NOT NULL,
        effects TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS editor_migration_review (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('rule', 'skill')),
        title TEXT NOT NULL,
        project_path TEXT,
        content TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS project_conversation_snapshots (
        id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('task', 'chat', 'group')),
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
        message_count INTEGER NOT NULL,
        messages_json TEXT NOT NULL,
        imported_at INTEGER NOT NULL,
        UNIQUE(project_path, fingerprint)
      );
      CREATE INDEX IF NOT EXISTS idx_project_conversation_snapshots_project
        ON project_conversation_snapshots(project_path);
    `);
}
