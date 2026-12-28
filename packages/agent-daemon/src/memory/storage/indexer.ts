import type Database from "better-sqlite3";
import type { EmbeddingModel } from "../../rag/vector.js";
import { searchableMemory } from "../search.js";
import { type IndexDocument, postingWriter } from "./postings.js";
import { vectorWriter, withBulkCache } from "./vectors.js";
import { type MemoryIdentity, type MemoryRow, memoryContentKey, memoryIdentity } from "./records.js";

export const MEMORY_SEARCH_INDEX_VERSION = 3;
// The feature set is identical. Only the physical posting format changed.
export const READABLE_MEMORY_INDEX_VERSIONS: readonly number[] = [2, MEMORY_SEARCH_INDEX_VERSION];
const PAGE_SIZE = 4096;

function activeIdentity(row: Pick<MemoryRow, "scope" | "botId" | "projectPath">, ownerId: string) {
  try {
    const identity = memoryIdentity(row, ownerId);
    if (identity.projectPath === row.projectPath && identity.botId === row.botId) return identity;
  } catch { /* Never index a malformed legacy scope. */ }
}

export function memoryIndexer(db: Database.Database, model?: EmbeddingModel) {
  const embed = model && vectorWriter(db, model);
  const post = postingWriter(db);
  const save = db.prepare(`INSERT OR FAIL INTO memory_search_rows(memory_id, version, embedding_model, embedding)
    VALUES (?, ?, ?, ?)`);
  const register = (id: string, data?: Uint8Array) => {
    save.run(id, MEMORY_SEARCH_INDEX_VERSION, model?.version ?? null, data ?? null);
  };

  // Inserts and edits arrive after invalidation, in the original write transaction.
  function batch(identity: MemoryIdentity, rows: readonly IndexDocument[]) {
    if (embed) embed.write(identity, rows, register);
    else for (const row of rows) register(row.id);
    post(identity, rows);
  }

  function single(row: MemoryRow, ownerId: string) {
    const identity = activeIdentity(row, ownerId);
    if (!identity || (row.state && row.state !== "active") || row.provenance?.supersededAt !== undefined) register(row.id);
    else batch(identity, [row]);
  }
  return { single, batch, finish: () => embed?.finish() };
}

type Legacy = Omit<IndexDocument, "pinned"> & {
  seq: string; ownerId: string; projectPath: string | null; botId: string | null; pinned: number;
  eligible: number; archived: number | null; version: number | null; missingKey: number;
};

/** Initial discovery walks physical rows once. Thereafter triggers record
 * changes even from old writers. Neither path materializes user-facing
 * evidence/claims or overwrites an existing embedding to refresh keywords. */
export function migrateSearchIndex(db: Database.Database, reviewExisting = false, progress?: () => void) {
  const initial = !db.prepare("SELECT 1 FROM memory_index_migrations WHERE version=?").get(MEMORY_SEARCH_INDEX_VERSION);
  const scan = initial || reviewExisting;
  if (!scan && !db.prepare("SELECT 1 FROM memory_index_pending LIMIT 1").get() &&
    !db.prepare("SELECT 1 FROM memories WHERE content_key IS NULL LIMIT 1").get()) return;

  function backfill() {
    const post = postingWriter(db);
    // A compatible writer may publish search terms without supplying a
    // content key. Route those originals through the same replay checks.
    if (!scan) db.exec("INSERT OR IGNORE INTO memory_index_pending SELECT id FROM memories WHERE content_key IS NULL");
    const replay = db.prepare("SELECT 1 FROM memory_tombstones LIMIT 1").get() ?
      db.prepare("SELECT 1 FROM memory_tombstones WHERE scope=? AND scope_id=? AND content_key=?") : undefined;
    const forget = db.prepare("DELETE FROM memories WHERE rowid=?");
    const saveKey = db.prepare("UPDATE OR FAIL memories SET content_key=? WHERE rowid=?");
    const invalidate = db.prepare("DELETE FROM memory_search_rows WHERE memory_id=?");
    const acknowledge = db.prepare("DELETE FROM memory_index_pending WHERE memory_id=?");
    const remove = db.prepare("DELETE FROM memory_search_terms WHERE memory_id=?");
    const register = db.prepare("INSERT OR FAIL INTO memory_search_rows(memory_id,version) VALUES(?,?)");
    const refresh = db.prepare("UPDATE memory_search_rows SET version=? WHERE memory_id=?");
    const exclude = db.prepare("UPDATE memory_search_rows SET version=?,embedding_model=NULL,embedding=NULL WHERE memory_id=?");
    const fields = `SELECT CAST(m.rowid AS TEXT) AS seq,m.id,m.scope,m.owner_id AS ownerId,m.project_path AS projectPath,
      m.bot_id AS botId,m.source,m.pinned,m.content,m.content_key IS NULL AS missingKey,
      s.version,p.superseded_at AS archived,
      (m.quarantined=0 AND m.memory_state='active' AND (m.valid_until IS NULL OR m.valid_until>unixepoch('subsec')*1000)) AS eligible`;
    const join = `LEFT JOIN memory_search_rows s ON s.memory_id=m.id
      LEFT JOIN project_memory_provenance p ON p.memory_id=m.id`;
    const source = `${fields} FROM memories m ${join}`;
    const first = db.prepare(scan ? `${source} ORDER BY m.rowid LIMIT ${PAGE_SIZE}` :
      `${fields} FROM memory_index_pending q CROSS JOIN memories m ON m.id=q.memory_id
        ${join} LIMIT ${PAGE_SIZE}`);
    const next = db.prepare(`${source} WHERE m.rowid>? ORDER BY m.rowid LIMIT ${PAGE_SIZE}`);
    let cursor: string | undefined;
    for (;;) {
      const page = (scan && cursor !== undefined ? next.all(cursor) : first.all()) as Legacy[];
      const batches = new Map<string, { identity: MemoryIdentity; rows: IndexDocument[] }>();
      for (const row of page) {
        // The upgrade already reads each original. Fill its key and check
        // previous derivatives here, without a second scope-wide pass.
        const identity = row.eligible && row.archived === null ? activeIdentity(row, row.ownerId) : undefined;
        const checkReplay = replay && row.source === "automatic" && identity;
        if (row.missingKey || checkReplay) {
          const digest = memoryContentKey(row.content);
          if (checkReplay && replay?.get(checkReplay.scope, checkReplay.scopeId, digest)) {
            forget.run(row.seq);
            continue;
          }
          if (row.missingKey) saveKey.run(digest, row.seq);
        }
        if (row.version !== null && READABLE_MEMORY_INDEX_VERSIONS.includes(row.version)) {
          if (!identity || !searchableMemory(row.content.trim())) {
            invalidate.run(row.id);
            register.run(row.id, MEMORY_SEARCH_INDEX_VERSION);
          } else acknowledge.run(row.id);
          continue;
        }
        if (row.version === null) register.run(row.id, MEMORY_SEARCH_INDEX_VERSION);
        else {
          remove.run(row.id);
          // An old embedding is reusable only for a still-authorized fact.
          const keep = identity && searchableMemory(row.content.trim());
          (keep ? refresh : exclude).run(MEMORY_SEARCH_INDEX_VERSION, row.id);
        }
        if (!identity) continue;
        const key = identity.scope + ":" + identity.scopeId;
        let batch = batches.get(key);
        if (!batch) batches.set(key, batch = { identity, rows: [] });
        batch.rows.push({ id: row.id, content: row.content, scope: row.scope, source: row.source, pinned: row.pinned === 1 });
      }
      for (const { identity, rows } of batches.values()) post(identity, rows);
      if (page.length) progress?.();
      if (page.length < PAGE_SIZE) break;
      cursor = page[page.length - 1].seq;
    }
    if (initial) db.prepare("INSERT INTO memory_index_migrations(version) VALUES(?)").run(MEMORY_SEARCH_INDEX_VERSION);
  }
  withBulkCache(db, () => db.inTransaction ? backfill() : db.transaction(backfill).immediate());
}
