import type { SummaryStore } from "./contracts.js";

export function initializeSummaries(storage: SummaryStore) {
  const db = storage.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_summary_projects (
      owner TEXT NOT NULL, path TEXT NOT NULL, born INTEGER NOT NULL, token TEXT NOT NULL, last_scan INTEGER,
      PRIMARY KEY(owner,path,born)
    );
    CREATE TABLE IF NOT EXISTS memory_summary_sources (
      owner TEXT NOT NULL, path TEXT NOT NULL, born INTEGER NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
      turns TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, touched INTEGER NOT NULL, nonce TEXT NOT NULL,
      PRIMARY KEY(kind,id)
    );
    CREATE INDEX IF NOT EXISTS idx_summary_opted ON memory_summary_sources(owner,path,born,enabled,touched);
    CREATE TABLE IF NOT EXISTS memory_summary_reviews (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, path TEXT NOT NULL, born INTEGER NOT NULL, fact_key TEXT NOT NULL,
      content TEXT NOT NULL, sources TEXT NOT NULL, created_at INTEGER NOT NULL, pending INTEGER NOT NULL DEFAULT 1,
      UNIQUE(owner,path,born,fact_key)
    );
    CREATE INDEX IF NOT EXISTS idx_summary_pending ON memory_summary_reviews(owner,pending,path,born);
    CREATE TRIGGER IF NOT EXISTS summary_global_revoke AFTER UPDATE OF enabled ON memory_policy_state
      WHEN NEW.enabled=0 AND OLD.enabled=1 BEGIN
      DELETE FROM memory_summary_reviews WHERE pending=1;
    END;
    CREATE TRIGGER IF NOT EXISTS summary_drop_project AFTER DELETE ON projects BEGIN
      DELETE FROM memory_summary_projects WHERE path=OLD.path;
      DELETE FROM memory_summary_reviews WHERE path=OLD.path;
      DELETE FROM memory_summary_sources WHERE path=OLD.path;
    END;
    CREATE TRIGGER IF NOT EXISTS summary_revoke_source AFTER DELETE ON memory_summary_sources WHEN OLD.enabled=1 BEGIN
      DELETE FROM memory_summary_reviews WHERE owner=OLD.owner AND path=OLD.path AND pending=1;
    END;
    CREATE TRIGGER IF NOT EXISTS summary_change_source AFTER UPDATE ON memory_summary_sources WHEN OLD.enabled=1 OR NEW.enabled=1 BEGIN
      DELETE FROM memory_summary_reviews WHERE owner=OLD.owner AND path=OLD.path AND pending=1;
    END;
    CREATE TRIGGER IF NOT EXISTS summary_chat_recall AFTER DELETE ON chat_messages BEGIN
      DELETE FROM memory_summary_sources WHERE kind='chat' AND id=OLD.session_id;
    END;
    CREATE TRIGGER IF NOT EXISTS summary_task_edit AFTER DELETE ON task_checkpoints BEGIN
      DELETE FROM memory_summary_sources WHERE kind='task' AND id=OLD.task_id;
    END;
    CREATE TRIGGER IF NOT EXISTS summary_task_retry AFTER DELETE ON task_rounds BEGIN
      DELETE FROM memory_summary_sources WHERE kind='task' AND id=OLD.task_id;
    END;
    CREATE TRIGGER IF NOT EXISTS summary_task_forget AFTER DELETE ON task_transcript BEGIN
      DELETE FROM memory_summary_sources WHERE kind='task' AND id=OLD.task_id;
    END;
  `);
  const columns = db.prepare("PRAGMA table_info(memory_summary_reviews)").all() as { name: string }[];
  if (!columns.some(column => column.name === "approved")) {
    db.exec("ALTER TABLE memory_summary_reviews ADD COLUMN approved INTEGER NOT NULL DEFAULT 0");
  }
  for (const [kind, table] of [["chat", "chat_sessions"], ["task", "tasks"]]) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS summary_drop_${kind} AFTER DELETE ON ${table} BEGIN
        DELETE FROM memory_summary_sources WHERE kind='${kind}' AND id=OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS summary_archive_${kind} AFTER UPDATE OF archived_at ON ${table} WHEN NEW.archived_at IS NOT NULL BEGIN
        UPDATE memory_summary_sources SET enabled=0, nonce=hex(randomblob(16)) WHERE kind='${kind}' AND id=OLD.id AND enabled=1;
      END;`);
  }
}
