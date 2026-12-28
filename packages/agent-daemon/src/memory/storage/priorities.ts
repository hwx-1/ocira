import type Database from "better-sqlite3";
import { MEMORY_PROJECT_RULE_KEY, MEMORY_REPLY_KEY } from "../search.js";

const PAGE = 4096;

/** Ordinary terms have a fixed posting budget. Rules and preferences must
 * instead find the newest eligible records, even with unordered legacy IDs.
 * Keep a covering order for these two lists in the same write transaction. */
export function initializePriorities(db: Database.Database, progress?: () => void) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_priority'").get()) return;
  const policy = (row: "OLD" | "NEW") => `
    (${row}.scope='global' AND ${row}.term='${MEMORY_REPLY_KEY}') OR
    (${row}.scope='project' AND ${row}.term='${MEMORY_PROJECT_RULE_KEY}')`;
  const publish = `
    INSERT INTO memory_priority(memory_id,scope,owner,stamp)
    SELECT id,NEW.scope,NEW.scope_id,updated_at FROM memories WHERE id=NEW.memory_id
    ON CONFLICT(memory_id,scope,owner) DO UPDATE SET stamp=excluded.stamp;`;
  const remove = `DELETE FROM memory_priority
    WHERE memory_id=OLD.memory_id AND scope=OLD.scope AND owner=OLD.scope_id;`;
  db.exec(`
    CREATE TABLE memory_priority(
      memory_id TEXT NOT NULL, scope TEXT NOT NULL, owner TEXT NOT NULL, stamp INTEGER NOT NULL,
      PRIMARY KEY(memory_id,scope,owner)
    ) WITHOUT ROWID;
    CREATE INDEX idx_memory_priority ON memory_priority(scope,owner,stamp DESC,memory_id);
    CREATE TRIGGER memory_priority_created AFTER INSERT ON memory_search_terms
      WHEN ${policy("NEW")} BEGIN ${publish} END;
    CREATE TRIGGER memory_priority_removed AFTER DELETE ON memory_search_terms
      WHEN ${policy("OLD")} BEGIN ${remove} END;
    CREATE TRIGGER memory_priority_detach AFTER UPDATE ON memory_search_terms
      WHEN (${policy("OLD")}) AND NOT (${policy("NEW")}) BEGIN ${remove} END;
    CREATE TRIGGER memory_priority_change AFTER UPDATE ON memory_search_terms
      WHEN ${policy("NEW")} BEGIN ${remove} ${publish} END;
    CREATE TRIGGER memory_priority_recency AFTER UPDATE OF updated_at ON memories
      WHEN OLD.updated_at!=NEW.updated_at BEGIN
      UPDATE memory_priority SET stamp=NEW.updated_at WHERE memory_id=NEW.id;
    END;
  `);

  // Seek directly between owners on the v2 primary key. Only walk the
  // policy term within each owner, never the ordinary word postings.
  const next = db.prepare(`SELECT scope_id FROM memory_search_terms
    WHERE scope=? AND scope_id>? ORDER BY scope_id LIMIT 1`);
  const range = `SELECT memory_id FROM memory_search_terms
    WHERE scope=? AND scope_id=? AND term=? AND memory_id>=? ORDER BY memory_id`;
  const bound = db.prepare(`${range} LIMIT 1 OFFSET ${PAGE}`);
  const fill = db.prepare(`INSERT INTO memory_priority(memory_id,scope,owner,stamp)
    SELECT t.memory_id,?,?,m.updated_at FROM (${range} LIMIT ${PAGE}) t
    CROSS JOIN memories m ON m.id=t.memory_id`);
  for (const [scope, term] of [["global", MEMORY_REPLY_KEY], ["project", MEMORY_PROJECT_RULE_KEY]]) {
    let owner: string | undefined = "";
    while (owner !== undefined) {
      let cursor: string | undefined = "";
      while (cursor !== undefined) {
        fill.run(scope, owner, scope, owner, term, cursor);
        cursor = (bound.get(scope, owner, term, cursor) as { memory_id: string } | undefined)?.memory_id;
        progress?.();
      }
      owner = (next.get(scope, owner) as { scope_id: string } | undefined)?.scope_id;
    }
  }
}
