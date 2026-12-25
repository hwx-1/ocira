import type Database from "better-sqlite3";

export const botAlertTables = `
      -- No lock-screen content, command, push token or account details are copied here.
      CREATE TABLE IF NOT EXISTS bot_reminders (
        id INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES bot_runs(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL REFERENCES task_attempts(id) ON DELETE CASCADE,
        source_seq INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('approval','input','review','failure','interrupted')),
        approval_id TEXT,
        owner TEXT NOT NULL,
        channel TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending','reserved','sending','submitted','unknown','cancelled','exhausted')),
        tries INTEGER NOT NULL DEFAULT 0,
        claim TEXT,
        next_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (run_id, attempt_id, kind, source_seq, channel)
      );
      CREATE INDEX IF NOT EXISTS idx_bot_reminders_due ON bot_reminders(channel, next_at) WHERE state='pending';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_reminders_claim ON bot_reminders(claim) WHERE claim IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_reminders_run ON bot_reminders(run_id, attempt_id, source_seq);
      CREATE INDEX IF NOT EXISTS idx_bot_reminders_pending ON bot_reminders(next_at) WHERE state='pending';
`;

export function migrateBotAlerts(db: Database.Database) {
  // Re-enabling an automation must not resurrect old, unsent lock-screen alerts.
  // An in-flight submission can already have reached the OS: never reset its key.
  db.exec(`
      CREATE TRIGGER IF NOT EXISTS mute_bot_alerts AFTER UPDATE OF enabled ON bots
      WHEN NEW.enabled=0 AND OLD.enabled<>0 BEGIN
        UPDATE bot_reminders SET state='cancelled',claim=NULL,updated_at=NEW.updated_at
          WHERE state IN ('pending','reserved') AND run_id IN (SELECT id FROM bot_runs WHERE bot_id=NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS mute_automation_alerts AFTER UPDATE OF enabled ON bot_automations
      WHEN NEW.enabled=0 AND OLD.enabled<>0 BEGIN
        UPDATE bot_reminders SET state='cancelled',claim=NULL,updated_at=NEW.updated_at
          WHERE state IN ('pending','reserved') AND run_id IN (SELECT id FROM bot_runs WHERE automation_id=NEW.id);
      END;
    `);
}
