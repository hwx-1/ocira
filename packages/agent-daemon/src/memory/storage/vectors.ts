import type Database from "better-sqlite3";
import { cosine, decodeVector, embedQuery, encodeVector, MIN_SIMILARITY, type EmbeddingModel } from "../../rag/vector.js";
import { MEMORY_SEARCH_BUCKET, searchableMemory } from "../search.js";
import { ACTIVE_MEMORY, type MemoryIdentity, type MemoryRow } from "./records.js";
import { vectorTree, type Bucket, type Member, type VectorSearchStats } from "./vector-tree.js";

type Document = Pick<MemoryRow, "id" | "content" | "source" | "pinned">;
type Pending = Document & { embedding_model: string | null; embedding: Uint8Array | null };
const key = (identity: MemoryIdentity) => [identity.scope, identity.scopeId] as const;
// Bound the transient vector working set to 16 MiB for the 256-d model.
export const VECTOR_BATCH_SIZE = 16384;
// A bulk load touches several B-trees in a random order. Give SQLite room
// for their hot pages only during that load, preserving caller configuration.
export function withBulkCache<T>(db: Database.Database, work: () => T): T {
  const { cache_size } = db.prepare("PRAGMA cache_size").get() as { cache_size: number };
  const { page_size } = db.prepare("PRAGMA page_size").get() as { page_size: number };
  const kib = cache_size < 0 ? -cache_size : cache_size * page_size / 1024;
  if (kib >= 131072) return work();
  db.pragma("cache_size = -131072");
  try { return work(); }
  finally { db.pragma(`cache_size = ${cache_size}`); }
}

type Groups = Record<Bucket, Member[]>;
const groups = (): Groups => ({ automatic: [], manual: [], pinned: [] });

function encode(model: EmbeddingModel, row: Document, batch: Groups, existing?: Float32Array) {
  const text = row.content.trim();
  const vector = searchableMemory(text) ? existing ?? model.embed(text) : undefined;
  if (!vector) return;
  if (vector.length !== model.dimensions) throw new Error("向量模型维度不匹配");
  batch[row.pinned ? "pinned" : row.source].push({ id: row.id, size: 1, sum: vector });
  return vector;
}

function vectorIndex(db: Database.Database, model: EmbeddingModel) {
  const tree = vectorTree(db);
  const generation = `ivf2:${model.dimensions}:${model.version}`;
  const state = db.prepare("SELECT generation FROM memory_vector_state WHERE scope=? AND owner=?");
  const current = (identity: MemoryIdentity) =>
    (state.get(...key(identity)) as { generation: string } | undefined)?.generation === generation;
  const pending = db.prepare("SELECT 1 FROM memory_vector_entries WHERE scope=? AND owner=? AND leaf IS NULL LIMIT 1");
  const discard = db.prepare("DELETE FROM memory_vector_entries WHERE memory_id=?");
  const update = db.prepare("UPDATE memory_search_rows SET embedding_model=?, embedding=? WHERE memory_id=?");

  // Scope discovery happens once per index generation. Further writes use
  // triggers and the partial pending index, never a per-query stale-row scan.
  function activate(identity: MemoryIdentity) {
    if (current(identity)) return;
    const params = key(identity);
    db.prepare(`DELETE FROM memory_vector_entries WHERE leaf IN
      (SELECT id FROM memory_vector_nodes WHERE scope=? AND owner=? AND leaf=1)`).run(...params);
    db.prepare("DELETE FROM memory_vector_nodes WHERE scope=? AND owner=?").run(...params);
    db.prepare(`INSERT INTO memory_vector_entries(memory_id,scope,owner)
      SELECT id,scope,? FROM memories WHERE scope=? AND project_path IS ? AND bot_id IS ? AND ${ACTIVE_MEMORY}
      ON CONFLICT(memory_id) DO NOTHING`)
      .run(identity.scopeId, identity.scope, identity.projectPath, identity.botId);
    db.prepare(`INSERT INTO memory_vector_state(scope,owner,generation) VALUES(?,?,?)
      ON CONFLICT(scope,owner) DO UPDATE SET generation=excluded.generation`).run(...params, generation);
  }

  function flush(identity: MemoryIdentity, batch: Groups) {
    for (const bucket of Object.keys(batch) as Bucket[]) tree.insertMany(identity, bucket, batch[bucket]);
  }

  const batch = db.transaction((identity: MemoryIdentity) => {
    activate(identity);
    tree.repair(identity);
    const rows = db.prepare(`SELECT e.memory_id AS id,memories.content,memories.pinned,memories.source,
        s.embedding_model,s.embedding,memories.id AS active
      FROM memory_vector_entries e INDEXED BY idx_memory_vector_pending
      LEFT JOIN memories ON memories.id=e.memory_id AND memories.scope=? AND project_path IS ? AND bot_id IS ? AND ${ACTIVE_MEMORY}
      LEFT JOIN memory_search_rows s ON s.memory_id=e.memory_id
      WHERE e.scope=? AND e.owner=? AND e.leaf IS NULL ORDER BY e.memory_id LIMIT ${VECTOR_BATCH_SIZE}`)
      .all(identity.scope, identity.projectPath, identity.botId, ...key(identity)) as (Pending & { active: string | null })[];
    const items = groups();
    for (const row of rows) {
      if (row.active === null) { discard.run(row.id); continue; }
      const saved = row.embedding_model === model.version && row.embedding
        ? decodeVector(row.embedding, model.dimensions) : undefined;
      const valid = saved && cosine(saved, saved) !== undefined ? saved : undefined;
      const vector = encode(model, row, items, valid);
      if (!valid || !vector) update.run(model.version, vector ? encodeVector(vector) : null, row.id);
      if (!vector) discard.run(row.id);
    }
    flush(identity, items);
    return rows.length;
  });

  return {
    write(identity: MemoryIdentity, rows: readonly Document[], register: (id: string, data?: Uint8Array) => void) {
      activate(identity);
      const items = groups();
      for (const row of rows) {
        const vector = encode(model, row, items);
        register(row.id, vector && encodeVector(vector));
        if (!vector) discard.run(row.id);
      }
      tree.repair(identity);
      flush(identity, items);
    },
    ensure(identity: MemoryIdentity, stats?: VectorSearchStats) {
      if (current(identity) && !tree.hasDirty(identity) && !pending.get(...key(identity))) return;
      const drain = () => {
        let count;
        do {
          count = batch.immediate(identity);
          if (stats) stats.rebuilt += count;
        } while (count === VECTOR_BATCH_SIZE);
      };
      const large = db.prepare(`SELECT 1 FROM memories WHERE scope=? AND project_path IS ? AND bot_id IS ?
        LIMIT 1 OFFSET 4095`).get(identity.scope, identity.projectPath, identity.botId);
      if (large) withBulkCache(db, drain);
      else drain();
    }
  };
}

export function vectorWriter(db: Database.Database, model: EmbeddingModel) {
  return vectorIndex(db, model).write;
}

type Neighbor = { id: string; similarity: number; updatedAt: number };
/** Bounded top K with a stable secondary order independent of tree traversal. */
function collect(bucket: Neighbor[], hit: Neighbor) {
  const before = bucket.findIndex(other => hit.similarity > other.similarity ||
    (hit.similarity === other.similarity && (hit.updatedAt > other.updatedAt ||
      (hit.updatedAt === other.updatedAt && hit.id < other.id))));
  if (before < 0) {
    if (bucket.length < MEMORY_SEARCH_BUCKET) bucket.push(hit);
  } else {
    bucket.splice(before, 0, hit);
    if (bucket.length > MEMORY_SEARCH_BUCKET) bucket.pop();
  }
}

export function vectorSearch(db: Database.Database, model: EmbeddingModel, input: string, stats?: VectorSearchStats) {
  const query = embedQuery(model, input);
  if (!query) return;
  const index = vectorIndex(db, model);
  return {
    ensure: (identity: MemoryIdentity) => index.ensure(identity, stats),
    nearest(identity: MemoryIdentity) {
      const buckets: Record<"pinned" | "manual" | "automatic", Neighbor[]> = { pinned: [], manual: [], automatic: [] };
      vectorTree(db).search(identity, model.version, query, (bucket, id, updatedAt, vector) => {
        const similarity = cosine(query, vector);
        if (similarity !== undefined && similarity >= MIN_SIMILARITY) {
          collect(buckets[bucket], { id, updatedAt, similarity });
        }
      }, stats);
      return new Map(Object.values(buckets).flat().map(hit => [hit.id, hit.similarity]));
    }
  };
}
