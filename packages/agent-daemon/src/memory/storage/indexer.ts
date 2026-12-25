import type Database from "better-sqlite3";
import { memoryIndexKeys } from "../search.js";
import { type MemoryRow, type MemoryIdentity, memoryIdentity } from "./records.js";

export const MEMORY_SEARCH_INDEX_VERSION = 2; // Rebuild hashed postings for diagnostic aliases and exact code/module matches.

export function memoryIndexer(db: Database.Database) {
  const remove = db.prepare("DELETE FROM memory_search_terms WHERE memory_id = ?");
  const register = db.prepare(`
    INSERT INTO memory_search_rows (memory_id, version) VALUES (?, ?)
    ON CONFLICT (memory_id) DO UPDATE SET version = excluded.version`);
  const insert = db.prepare("INSERT INTO memory_search_terms (scope, scope_id, term, memory_id) VALUES (?, ?, ?, ?)");
  return (row: MemoryRow) => {
    remove.run(row.id);
    register.run(row.id, MEMORY_SEARCH_INDEX_VERSION);
    let identity: MemoryIdentity;
    try { identity = memoryIdentity(row); } catch { return; }
    // Malformed legacy scopes remain manageable but must never be searched.
    if (identity.projectPath !== row.projectPath || identity.botId !== row.botId) return;
    for (const key of memoryIndexKeys({ ...row, pinned: row.pinned ? 1 : 0 })) {
      insert.run(identity.scope, identity.scopeId, key, row.id);
    }
  };
}
