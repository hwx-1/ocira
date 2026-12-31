import type Database from "better-sqlite3";

export const chatTables = `
      CREATE TABLE IF NOT EXISTS chat_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '新对话',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS remote_chat_origins (
        session_id TEXT PRIMARY KEY,
        pairing_id TEXT NOT NULL,
        project_path TEXT
      );
      CREATE TRIGGER IF NOT EXISTS drop_remote_chat_origin AFTER DELETE ON chat_sessions BEGIN
        DELETE FROM remote_chat_origins WHERE session_id = OLD.id;
      END;

      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        images TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, id);

      CREATE TABLE IF NOT EXISTS named_agent_runs (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        session_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        user_message_id INTEGER NOT NULL UNIQUE,
        message_id INTEGER NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled','interrupted')),
        payload TEXT NOT NULL,
        UNIQUE(owner, request_id)
      );
      CREATE INDEX IF NOT EXISTS idx_named_agent_session ON named_agent_runs(session_id, owner, message_id);
      CREATE TRIGGER IF NOT EXISTS drop_named_agent_run AFTER DELETE ON chat_messages
        BEGIN
          DELETE FROM named_agent_runs WHERE message_id = OLD.id OR user_message_id = OLD.id;
        END;
`;

export function migrateChatSessions(db: Database.Database) {
  const chatCols = db.prepare("PRAGMA table_info(chat_sessions)").all() as { name: string }[];
  if (!chatCols.some((c) => c.name === "archived_at")) {
    db.exec("ALTER TABLE chat_sessions ADD COLUMN archived_at INTEGER");
  }
  if (!chatCols.some((c) => c.name === "bot_id")) {
    db.exec("ALTER TABLE chat_sessions ADD COLUMN bot_id TEXT");
  }
  if (!chatCols.some((c) => c.name === "cli_sessions")) {
    db.exec("ALTER TABLE chat_sessions ADD COLUMN cli_sessions TEXT");
  }
  if (!chatCols.some((c) => c.name === "group_id")) {
    db.exec("ALTER TABLE chat_sessions ADD COLUMN group_id TEXT");
  }
  if (!chatCols.some((c) => c.name === "project_path")) {
    // Historical chat ownership cannot be inferred from the user's latest workspace or a mutable Bot profile.
    db.exec("ALTER TABLE chat_sessions ADD COLUMN project_path TEXT");
  }
}

export function migrateChatMessages(db: Database.Database) {
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_sessions_group_bot ON chat_sessions(group_id, bot_id) WHERE group_id IS NOT NULL");
  const chatMessageCols = db.prepare("PRAGMA table_info(chat_messages)").all() as { name: string }[];
  for (const column of ["attachment_ids", "artifact_ids", "named_agent_owner"] as const) {
    if (!chatMessageCols.some((c) => c.name === column)) db.exec(`ALTER TABLE chat_messages ADD COLUMN ${column} TEXT`);
  }
  const attachmentCols = db.prepare("PRAGMA table_info(attachments)").all() as { name: string }[];
  if (!attachmentCols.some((c) => c.name === "kind")) db.exec("ALTER TABLE attachments ADD COLUMN kind TEXT");
  if (!attachmentCols.some((c) => c.name === "workspace_path")) db.exec("ALTER TABLE attachments ADD COLUMN workspace_path TEXT");
  if (!attachmentCols.some((c) => c.name === "relative_path")) db.exec("ALTER TABLE attachments ADD COLUMN relative_path TEXT");
  if (!chatMessageCols.some((c) => c.name === "task_id")) {
    db.exec("ALTER TABLE chat_messages ADD COLUMN task_id TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_chat_messages_task_session ON chat_messages(task_id, session_id) WHERE task_id IS NOT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS idx_chat_sessions_bot ON chat_sessions(bot_id, archived_at, updated_at)");
}
