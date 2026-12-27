// One inbox per cloud account and host. Never persist the request body or host credentials.
export const communicationTables = `
  CREATE TABLE IF NOT EXISTS command_receipts (
    request_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, response TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS offline_receipts (
    scope TEXT NOT NULL, command_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
    reservation TEXT NOT NULL, response TEXT, ack_pending INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(scope, command_id)
  );
  CREATE INDEX IF NOT EXISTS offline_acks ON offline_receipts(scope, updated_at) WHERE ack_pending=1;
`;

// Install after task migrations. Every exit from the queue (delete, merge, cancel or
// dequeue) must retire the queued projection. A consumed turn has its own event.
export const historyTables = `
  CREATE TABLE IF NOT EXISTS history_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL, local_id TEXT NOT NULL, payload TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS history_retired_approvals (
    task_id TEXT NOT NULL, approval_id TEXT NOT NULL, PRIMARY KEY(task_id, approval_id)
  );
  CREATE TABLE IF NOT EXISTS history_reconciliations (scope TEXT PRIMARY KEY);
  CREATE TRIGGER IF NOT EXISTS history_followup_delete AFTER DELETE ON task_followups BEGIN
    INSERT INTO history_changes(kind, local_id, payload)
      VALUES ('followUp', OLD.task_id, json_object('followUpId', OLD.id));
    UPDATE task_events SET recalled_at = CAST(strftime('%s','now') AS INTEGER) * 1000
      WHERE task_id = OLD.task_id AND recalled_at IS NULL AND json_valid(event_json)
      AND json_extract(event_json, '$.type') = 'task.follow_up_queued'
      AND json_extract(event_json, '$.followUpId') = OLD.id;
  END;
`;
