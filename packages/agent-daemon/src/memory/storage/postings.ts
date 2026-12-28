import type Database from "better-sqlite3";
import { batchWordKeys, memoryIndexKeys, MEMORY_PROJECT_RULE_KEY, MEMORY_REPLY_KEY } from "../search.js";
import type { MemoryIdentity, MemoryRow } from "./records.js";

export type IndexDocument = Pick<MemoryRow, "id" | "content" | "scope" | "source" | "pinned">;

// A 32-bit word is losslessly representable in both SQLite drivers. Keep it
// unsigned on disk so the high bit also works in SQLite's 64-bit expressions.
const WIDTH = 32;

/** Physical formats are independent of the lexical and embedding models.
 * Early integer indexes store one unique (term,doc) pair per match. Preserve
 * both ID spaces and rebuild only their adjacency lists, in the enclosing
 * migration transaction. A unique pair contributes its bit exactly once. */
export function initializePostings(db: Database.Database, progress?: () => void) {
  const pairs = db.prepare("SELECT 1 FROM pragma_table_info('memory_postings') WHERE name='doc'").get();
  if (pairs) db.exec(`
    DROP TRIGGER IF EXISTS memory_document_delete;
    ALTER TABLE memory_postings RENAME TO memory_posting_pairs;
    ALTER TABLE memory_documents ADD COLUMN terms TEXT NOT NULL DEFAULT '[]';
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_lexicons (
      id INTEGER PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, UNIQUE(scope,owner)
    );
    CREATE TABLE IF NOT EXISTS memory_documents (
      id INTEGER PRIMARY KEY, memory_id TEXT NOT NULL UNIQUE, lexicon INTEGER NOT NULL,
      terms TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_terms (
      id INTEGER PRIMARY KEY, lexicon INTEGER NOT NULL, digest BLOB NOT NULL, UNIQUE(lexicon,digest)
    );
    CREATE TABLE IF NOT EXISTS memory_postings (
      term INTEGER NOT NULL, segment INTEGER NOT NULL, bits INTEGER NOT NULL CHECK(bits BETWEEN 0 AND 4294967295),
      PRIMARY KEY(term,segment)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS memory_segment_empty AFTER UPDATE OF bits ON memory_postings
      WHEN NEW.bits=0 BEGIN
      DELETE FROM memory_postings WHERE term=NEW.term AND segment=NEW.segment;
      DELETE FROM memory_terms WHERE id=NEW.term
        AND NOT EXISTS (SELECT 1 FROM memory_postings WHERE term=NEW.term);
    END;
    CREATE TRIGGER IF NOT EXISTS memory_document_delete AFTER DELETE ON memory_documents BEGIN
      -- The reverse list bounds this update even for words present in
      -- every document. Only an emptied segment needs a dictionary check.
      UPDATE OR FAIL memory_postings SET bits=bits & ~(1 << (OLD.id & 31))
        WHERE term IN (SELECT value FROM json_each(OLD.terms)) AND segment=(OLD.id >> 5);
      DELETE FROM memory_lexicons WHERE id=OLD.lexicon
        AND NOT EXISTS (SELECT 1 FROM memory_terms WHERE lexicon=OLD.lexicon);
    END;
  `);
  if (!pairs) return;
  // Walk each primary key in order. Finish the last term even if it has
  // more hits than the page size. This keeps every bitmap in one aggregate
  // and avoids one large temporary sort for the entire old posting list.
  function convert(table: string, key: string, limit: number, sql: string) {
    const end = db.prepare(`SELECT CAST(max(${key}) AS TEXT) AS value FROM
      (SELECT ${key} FROM ${table} WHERE ${key}>=? ORDER BY ${key} LIMIT ${limit})`);
    const next = db.prepare(`SELECT CAST(${key} AS TEXT) AS value FROM ${table}
      WHERE ${key}>? ORDER BY ${key} LIMIT 1`);
    const write = db.prepare(sql);
    let start: string | undefined = "-9223372036854775808";
    while (start !== undefined) {
      const { value } = end.get(start) as { value: string | null };
      if (value === null) break;
      write.run(start, value);
      progress?.();
      start = (next.get(value) as { value: string } | undefined)?.value;
    }
  }
  convert("memory_documents", "id", 4096, `UPDATE OR FAIL memory_documents SET terms=(
    SELECT json_group_array(term) FROM memory_posting_pairs WHERE doc=memory_documents.id
  ) WHERE id BETWEEN ? AND ?`);
  convert("memory_posting_pairs", "term", 65536, `INSERT OR FAIL INTO memory_postings(term,segment,bits)
    SELECT term, doc >> 5, sum(1 << (doc & 31)) FROM memory_posting_pairs
    WHERE term BETWEEN ? AND ? GROUP BY term, doc >> 5`);
  db.exec("DROP TABLE memory_posting_pairs");
}

/** Keep the complete SHA-256 key once per scope. A posting stores membership
 * for up to 32 adjacent documents. Explicit INTEGER PRIMARY KEYs keep these
 * addresses stable across VACUUM. A reverse term list makes deletion local. */
export function postingWriter(db: Database.Database) {
  const space = db.prepare("SELECT id FROM memory_lexicons WHERE scope=? AND owner=?");
  const createSpace = db.prepare("INSERT INTO memory_lexicons(scope,owner) VALUES(?,?)");
  const document = db.prepare("INSERT INTO memory_documents(memory_id,lexicon,terms) VALUES(?,?,?)");
  const find = db.prepare("SELECT id FROM memory_terms WHERE lexicon=? AND digest=?");
  const term = db.prepare("INSERT INTO memory_terms(lexicon,digest) VALUES(?,?) ON CONFLICT(lexicon,digest) DO NOTHING");
  const unpack = "SELECT CAST(key AS INTEGER),?,value FROM json_each(?)";
  const merge = db.prepare(`INSERT INTO memory_postings(term,segment,bits) ${unpack}
    WHERE true ON CONFLICT(term,segment) DO UPDATE SET bits=bits | excluded.bits`);
  const append = db.prepare(`INSERT OR FAIL INTO memory_postings(term,segment,bits) ${unpack}`);
  // Retain the two small policy lists and previously indexed v2 scopes.
  const policy = db.prepare("INSERT INTO memory_search_terms(scope,scope_id,term,memory_id) VALUES(?,?,?,?)");
  return (identity: MemoryIdentity, rows: readonly IndexDocument[]) => {
    const args = [identity.scope, identity.scopeId] as const;
    const words = batchWordKeys();
    const terms = new Map<string, number>();
    let lexicon: number | undefined;
    let segment = -1;
    let writeSegment = merge;
    let masks: Record<number, number> = Object.create(null);
    function flush() {
      if (segment < 0) return;
      writeSegment.run(segment, JSON.stringify(masks));
      // SQLite allocates increasing document IDs under the same writer
      // lock. Only the first segment can overlap an earlier batch. Later
      // segments append without an UPSERT statement journal. A conflict
      // is an invariant violation and aborts the entire caller transaction.
      writeSegment = append;
    }
    for (const row of rows) {
      const keys = memoryIndexKeys({ ...row, pinned: Number(row.pinned) }, words);
      if (!keys.length) continue;
      lexicon ??= (space.get(...args) as { id: number } | undefined)?.id ?? Number(createSpace.run(...args).lastInsertRowid);
      const ids = [];
      for (const key of keys) {
        if (key === MEMORY_PROJECT_RULE_KEY || key === MEMORY_REPLY_KEY) {
          policy.run(...args, key, row.id);
          continue;
        }
        let id = terms.get(key);
        if (id === undefined) {
          const digest = Buffer.from(key, "hex");
          const saved = term.run(lexicon, digest);
          id = saved.changes ? Number(saved.lastInsertRowid) : (find.get(lexicon, digest) as { id: number }).id;
          if (terms.size === 8192) terms.clear();
          terms.set(key, id);
        }
        ids.push(id);
      }
      const doc = Number(document.run(row.id, lexicon, JSON.stringify(ids)).lastInsertRowid);
      if (!Number.isSafeInteger(doc) || doc <= 0) throw new Error("倒排索引文档编号超出范围");
      const next = Math.floor(doc / WIDTH);
      if (segment !== next) {
        flush();
        segment = next;
        masks = Object.create(null);
      }
      const bit = 1 << (doc % WIDTH);
      for (const id of ids) masks[id] = ((masks[id] ?? 0) | bit) >>> 0;
    }
    flush();
  };
}

type Match = { memory_id: string };

/** Probe each format by its scoped key. Read at most one bounded prefix
 * from each, including during an incremental upgrade of a populated file. */
export function postingReader(db: Database.Database) {
  const current = db.prepare(`SELECT p.segment,p.bits FROM memory_postings p
    WHERE p.term=(SELECT id FROM memory_terms WHERE lexicon=(
      SELECT id FROM memory_lexicons WHERE scope=? AND owner=?) AND digest=?)
    ORDER BY p.segment DESC LIMIT ?`);
  const documents = db.prepare(`SELECT d.memory_id FROM json_each(?) ids
    CROSS JOIN memory_documents d ON d.id=ids.value ORDER BY ids.key`);
  const previous = db.prepare(`SELECT memory_id FROM memory_search_terms
    WHERE scope=? AND scope_id=? AND term=? ORDER BY memory_id DESC LIMIT ?`);
  return (identity: MemoryIdentity, term: string, limit: number) => {
    const args = [identity.scope, identity.scopeId] as const;
    // Every nonempty segment contributes at least one result. The SQL
    // limit therefore bounds the whole read. Finish the statement before
    // decoding so no partial cursor survives when another term is bound.
    const segments = current.all(...args, Buffer.from(term, "hex"), limit) as { segment: number; bits: number }[];
    const ids: number[] = [];
    for (const row of segments) {
      for (let bits = row.bits; bits && ids.length < limit;) {
        const bit = 31 - Math.clz32(bits);
        ids.push(row.segment * WIDTH + bit);
        bits ^= 1 << bit;
      }
      if (ids.length === limit) break;
    }
    const hits = ids.length ? documents.all(JSON.stringify(ids)) as Match[] : [];
    const old = previous.all(...args, term, limit) as Match[];
    if (!hits.length) return old;
    if (!old.length) return hits;
    return hits.concat(old).sort((a, b) => a.memory_id < b.memory_id ? 1 : a.memory_id > b.memory_id ? -1 : 0).slice(0, limit);
  };
}
