export const executionTables = `
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_path TEXT NOT NULL,
        title TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dag_nodes (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        expert_id TEXT NOT NULL,
        status TEXT NOT NULL,
        input_payload TEXT,
        output_payload TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        action_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        resolved_by TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
`;

// Bun's bundled SQLite runs without foreign key enforcement. Clean up on both engines
// so a deleted thread can never pass a grant to another one that reuses its id.
export const conversationApprovalTables = `
      CREATE TABLE IF NOT EXISTS conversation_approval_grants (
        owner TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('task', 'chat', 'groupThread')),
        conversation_id TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        granted_at INTEGER NOT NULL,
        PRIMARY KEY (kind, conversation_id, owner)
      );
      CREATE TRIGGER IF NOT EXISTS drop_task_grant AFTER DELETE ON tasks BEGIN
        DELETE FROM conversation_approval_grants WHERE kind = 'task' AND conversation_id = OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS drop_chat_grant AFTER DELETE ON chat_sessions BEGIN
        DELETE FROM conversation_approval_grants WHERE kind = 'chat' AND conversation_id = OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS drop_thread_grant AFTER DELETE ON group_threads BEGIN
        DELETE FROM conversation_approval_grants WHERE kind = 'groupThread' AND conversation_id = OLD.id;
      END;
      CREATE TABLE IF NOT EXISTS mcp_tool_grants (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        scope_kind TEXT NOT NULL CHECK (scope_kind IN ('server-readonly', 'tool')),
        server_key TEXT NOT NULL,
        server_name TEXT NOT NULL,
        tool_name TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        UNIQUE(owner, scope_kind, server_key, tool_name)
      );
`;
