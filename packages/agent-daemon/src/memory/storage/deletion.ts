import type Database from "better-sqlite3";
import { ACCOUNT_PARTITION_PREFIX, memoryContentKey, type MemoryIdentity } from "./records.js";

/** Bun's Statement.run().changes includes rows affected by triggers, unlike
 * better-sqlite3. Read SQLite's direct count on the same connection, before
 * any other write. The predicate is internal SQL, all values are bound. */
export function deleteMemorySet(db: Database.Database, where: string, args: string[]): number {
  db.prepare(`DELETE FROM memories WHERE ${where}`).run(...args);
  return (db.prepare("SELECT changes() AS removed").get() as { removed: number }).removed;
}

/** An old engine can bypass the JS store. Leave guards in SQLite as well.
 * No memory text, model payload or source identifiers are stored here. */
export function initializeDeletionGuards(db: Database.Database) {
  const partition = (row: "OLD" | "NEW") =>
    `(CASE WHEN ${row}.owner_id='desktop' THEN '' ELSE '${ACCOUNT_PARTITION_PREFIX}'||${row}.owner_id||'/' END)
      ||COALESCE(${row}.project_path,${row}.bot_id,'')`;
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_deleted_ids (id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS memory_forget_id AFTER DELETE ON memories BEGIN
      INSERT INTO memory_deleted_ids(id) VALUES(OLD.id) ON CONFLICT DO NOTHING;
      INSERT INTO memory_tombstones(scope,scope_id,content_key)
        SELECT OLD.scope,${partition("OLD")},OLD.content_key WHERE OLD.content_key IS NOT NULL
        ON CONFLICT DO NOTHING;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_deny_deleted_insert BEFORE INSERT ON memories
      WHEN EXISTS(SELECT 1 FROM memory_deleted_ids WHERE id=NEW.id)
        OR (NEW.source='automatic' AND EXISTS(SELECT 1 FROM memory_tombstones
          WHERE scope=NEW.scope AND scope_id=${partition("NEW")} AND content_key=NEW.content_key))
      BEGIN SELECT RAISE(ABORT,'已删除的记忆不可回放'); END;
    CREATE TRIGGER IF NOT EXISTS memory_deny_deleted_move BEFORE UPDATE OF id ON memories
      WHEN EXISTS(SELECT 1 FROM memory_deleted_ids WHERE id=NEW.id)
      BEGIN SELECT RAISE(ABORT,'已删除的记忆不可回放'); END;
  `);
}

/** The two candidate repositories are optional. Match only the deleted
 * knowledge in its authorized namespace. Independent in-flight work survives. */
export function discardPendingCopies(db: Database.Database, identity: MemoryIdentity, key: string) {
  if (identity.scope !== "project") return;
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  for (const [table, column, pending] of [
    ["memory_candidates", "project_path", "state='pending'"],
    ["memory_summary_reviews", "path", "pending=1"]
  ]) {
    if (!exists.get(table)) continue;
    const rows = db.prepare(`SELECT id,content FROM ${table} WHERE owner=? AND ${column}=? AND ${pending}`)
      .all(identity.ownerId, identity.projectPath) as { id: string; content: string }[];
    const remove = db.prepare(`DELETE FROM ${table} WHERE id=? AND owner=? AND ${pending}`);
    for (const row of rows) {
      if (memoryContentKey(row.content) === key) remove.run(row.id, identity.ownerId);
    }
  }
}
