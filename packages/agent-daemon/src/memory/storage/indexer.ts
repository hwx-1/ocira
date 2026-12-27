import type Database from "better-sqlite3";
import type { EmbeddingModel } from "../../rag/vector.js";
import { vectorWriter } from "./vectors.js";
import { memoryIndexKeys } from "../search.js";
import { type MemoryRow, type MemoryIdentity, memoryIdentity } from "./records.js";

export const MEMORY_SEARCH_INDEX_VERSION = 2; // Rebuild hashed postings for diagnostic aliases and exact code/module matches.

export function memoryIndexer(db: Database.Database, model?: EmbeddingModel) {
  const embed = model && vectorWriter(db, model);
  const remove = db.prepare("DELETE FROM memory_search_terms WHERE memory_id = ?");
  const save = db.prepare(`
    INSERT INTO memory_search_rows (memory_id, version, embedding_model, embedding) VALUES (?, ?, ?, ?)
    ON CONFLICT (memory_id) DO UPDATE SET version=excluded.version,
      embedding_model=excluded.embedding_model, embedding=excluded.embedding`);
  const insert = db.prepare(`INSERT INTO memory_search_terms (scope, scope_id, term, memory_id)
    SELECT ?, ?, value, ? FROM json_each(?)`);
  const register = (id: string, data?: Uint8Array) => {
    save.run(id, MEMORY_SEARCH_INDEX_VERSION, model?.version ?? null, data ?? null);
  };

  // All rows in a batch are newly inserted active records of one validated
  // identity. Store the final embedding in one write, firing the trigger once.
  function batch(identity: MemoryIdentity, rows: readonly MemoryRow[]) {
    if (embed) embed(identity, rows, register);
    else for (const row of rows) register(row.id);
    for (const row of rows) {
      const keys = memoryIndexKeys({ ...row, pinned: row.pinned ? 1 : 0 });
      if (keys.length) insert.run(identity.scope, identity.scopeId, row.id, JSON.stringify(keys));
    }
  }

  function single(row: MemoryRow) {
    remove.run(row.id);
    let identity: MemoryIdentity;
    try { identity = memoryIdentity(row); } catch { register(row.id); return; }
    // Malformed legacy scopes and archived records must never be searched.
    if (identity.projectPath !== row.projectPath || identity.botId !== row.botId || row.provenance?.supersededAt !== undefined) {
      register(row.id);
      return;
    }
    batch(identity, [row]);
  }
  return { single, batch };
}
