import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { DeferWarmup, WarmStep } from "./warmup.js";
import { shortTranslationQuery } from "./semantic.js";
import { cosine, decodeVector, embedQuery, encodeVector, MIN_SIMILARITY, type EmbeddingModel } from "../../rag/vector.js";
import { MEMORY_SEARCH_BUCKET, searchableMemory } from "../search.js";
import { ACTIVE_MEMORY, type MemoryIdentity, type MemoryRow } from "./records.js";
import { vectorTree, type Bucket, type VectorSearchStats } from "./vector-tree.js";
import { VECTOR_BATCH_SIZE, type Member } from "./vector-load.js";
import { warmLoader } from "./vector-warm.js";
export { VECTOR_BATCH_SIZE } from "./vector-load.js";

type Document = Pick<MemoryRow, "id" | "content" | "source" | "pinned">;
type Pending = Document & { embedding_model: string | null; embedding: Uint8Array | null };
const key = (identity: MemoryIdentity) => [identity.scope, identity.scopeId] as const;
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

const BULK_THRESHOLD = 4096;
const SLICE_SIZE = 96;
const REPAIR_BATCH = 16;
type Loader = ReturnType<ReturnType<typeof vectorTree>["bulk"]>;
type Stored = Pending & { seq: string; active: string | null };

// The last column of the scope index is rowid. Keep its full 64-bit value
// through JS and use it only within a build. Both synchronous and deferred
// loads walk the same key ranges and apply exactly the same eligibility.
function sourcePages(db: Database.Database, identity: MemoryIdentity, source: "originals" | "pending") {
  const params: (string | null)[] = [identity.ownerId, identity.scope, identity.projectPath, identity.botId];
  const originals = source === "originals";
  const column = originals ? "memories.rowid" : "e.memory_id";
  const sql = originals
    ? `SELECT CAST(memories.rowid AS TEXT) AS seq,id,content,pinned,source,
        s.embedding_model,s.embedding,s.memory_id AS active
      FROM memories INDEXED BY idx_memories_vector_order
      CROSS JOIN memory_search_rows s ON s.memory_id=memories.id
      WHERE owner_id=? AND scope=? AND project_path IS ? AND bot_id IS ? AND ${ACTIVE_MEMORY}`
    : `SELECT e.memory_id AS seq,e.memory_id AS id,memories.content,memories.pinned,memories.source,
        s.embedding_model,s.embedding,s.memory_id AS active
      FROM memory_vector_entries e INDEXED BY idx_memory_vector_pending
      LEFT JOIN memories ON memories.id=e.memory_id AND owner_id=? AND memories.scope=?
        AND project_path IS ? AND bot_id IS ? AND ${ACTIVE_MEMORY}
      LEFT JOIN memory_search_rows s ON s.memory_id=memories.id
      WHERE e.scope=? AND e.owner=? AND e.leaf IS NULL`;
  if (!originals) params.push(...key(identity));
  const first = db.prepare(`${sql} ORDER BY ${column} LIMIT ?`);
  const next = db.prepare(`${sql} AND ${column}>? ORDER BY ${column} LIMIT ?`);
  return (cursor: string | undefined, limit: number) => (cursor === undefined
    ? first.all(...params, limit)
    : next.all(...params, cursor, limit)) as Stored[];
}

function vectorIndex(db: Database.Database, model: EmbeddingModel) {
  const tree = vectorTree(db);
  const generation = `ivf2:${model.dimensions}:${model.version}`;
  const state = db.prepare("SELECT generation FROM memory_vector_state WHERE scope=? AND owner=?");
  const version = (identity: MemoryIdentity) =>
    (state.get(...key(identity)) as { generation: string } | undefined)?.generation;
  const current = (identity: MemoryIdentity) => version(identity) === generation;
  const pending = db.prepare("SELECT 1 FROM memory_vector_entries WHERE scope=? AND owner=? AND leaf IS NULL LIMIT 1");
  const discard = db.prepare("DELETE FROM memory_vector_entries WHERE memory_id=?");
  const update = db.prepare("UPDATE OR FAIL memory_search_rows SET embedding_model=?, embedding=? WHERE memory_id=?");
  const mark = db.prepare(`INSERT INTO memory_vector_state(scope,owner,generation) VALUES(?,?,?)`);
  const unmark = db.prepare("DELETE FROM memory_vector_state WHERE scope=? AND owner=?");

  function reset(identity: MemoryIdentity) {
    const params = key(identity);
    unmark.run(...params);
    db.prepare("DELETE FROM memory_vector_entries WHERE scope=? AND owner=? AND leaf IS NULL").run(...params);
    db.prepare(`DELETE FROM memory_vector_entries WHERE leaf IN
      (SELECT id FROM memory_vector_nodes WHERE scope=? AND owner=? AND leaf=1)`).run(...params);
    db.prepare("DELETE FROM memory_vector_nodes WHERE scope=? AND owner=?").run(...params);
  }

  // Replacing a model or recovering a cancelled job can also entail a
  // million deletes. Reclaim a bounded set of old leaf blocks per commit.
  // During this phase every original is still ahead of the scan cursor.
  function reclaimer(identity: MemoryIdentity) {
    const keys = key(identity);
    const queued = db.prepare(`DELETE FROM memory_vector_entries WHERE memory_id IN
      (SELECT memory_id FROM memory_vector_entries INDEXED BY idx_memory_vector_pending
       WHERE scope=? AND owner=? AND leaf IS NULL LIMIT 1024)`);
    const nodes = db.prepare(`SELECT id FROM memory_vector_nodes INDEXED BY idx_memory_vector_children
      WHERE scope=? AND owner=? ORDER BY parent,bucket,id LIMIT 16`);
    const entries = db.prepare(`DELETE FROM memory_vector_entries INDEXED BY idx_memory_vector_leaf
      WHERE leaf IN (SELECT value FROM json_each(?))`);
    const remove = db.prepare("DELETE FROM memory_vector_nodes WHERE id IN (SELECT value FROM json_each(?))");
    return () => {
      if (queued.run(...keys).changes === 1024) return false;
      const batch = nodes.all(...keys) as { id: number }[];
      if (!batch.length) return true;
      const ids = JSON.stringify(batch.map(row => row.id));
      entries.run(ids);
      remove.run(ids);
      return false;
    };
  }

  // A write can arrive before the first query after an upgrade. Never copy
  // an entire cold scope into the pending queue just to edit one document.
  // A missing generation is itself a durable request to rebuild in row order.
  function ready(identity: MemoryIdentity) {
    if (current(identity)) return true;
    const prior = db.prepare(`SELECT 1 FROM memories INDEXED BY idx_memories_vector_order
      CROSS JOIN memory_search_rows s ON s.memory_id=memories.id
      WHERE owner_id=? AND scope=? AND project_path IS ? AND bot_id IS ? LIMIT 1`)
      .get(identity.ownerId, identity.scope, identity.projectPath, identity.botId);
    if (prior) return false;
    reset(identity);
    mark.run(...key(identity), generation);
    return true;
  }

  function flush(identity: MemoryIdentity, batch: Groups, loader?: Pick<Loader, "add">) {
    for (const bucket of Object.keys(batch) as Bucket[]) {
      if (loader) loader.add(bucket, batch[bucket]);
      else tree.insertMany(identity, bucket, batch[bucket]);
    }
  }

  function restore(identity: MemoryIdentity, rows: Stored[], loader?: Pick<Loader, "add">) {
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
    flush(identity, items, loader);
  }

  function consume(identity: MemoryIdentity, source: "originals" | "pending") {
    const read = sourcePages(db, identity, source);
    let loader = source === "originals" ? tree.bulk(identity, true) : undefined;
    let count = 0, cursor: string | undefined;
    for (;;) {
      const rows = read(cursor, VECTOR_BATCH_SIZE);
      if (rows.length >= BULK_THRESHOLD) loader ??= tree.bulk(identity);
      restore(identity, rows, loader);
      count += rows.length;
      if (rows.length < VECTOR_BATCH_SIZE) break;
      cursor = rows[rows.length - 1].seq;
    }
    loader?.finish();
    return count;
  }

  function rebuild(identity: MemoryIdentity) {
    reset(identity);
    const count = consume(identity, "originals");
    mark.run(...key(identity), generation);
    return count;
  }

  // Never hold a writer transaction over a yield. The temporary generation
  // enables the same insert/change/delete triggers as a published tree, but
  // cannot be queried. A restart discards the partial tree and replays current
  // eligible rows. No rowid cursor is persisted across process lifetimes.
  function prepareWarmup(identity: MemoryIdentity): WarmStep | undefined {
    const keys = key(identity);
    const initial = version(identity);
    const rebuildAll = initial !== generation;
    if (rebuildAll) {
      const large = db.prepare(`SELECT 1 FROM memories INDEXED BY idx_memories_vector_order
        WHERE owner_id=? AND scope=? AND project_path IS ? AND bot_id IS ? LIMIT 1 OFFSET ${SLICE_SIZE}`)
        .get(identity.ownerId, identity.scope, identity.projectPath, identity.botId);
      // The originals may have shrunk since a prior build was interrupted.
      if (!large && !db.prepare("SELECT 1 FROM memory_vector_nodes WHERE scope=? AND owner=? LIMIT 1 OFFSET 1")
        .get(...keys) && !pending.get(...keys)) return;
    } else {
      const backlog = pending.get(...keys) && db.prepare(`SELECT 1 FROM memory_vector_entries
        WHERE scope=? AND owner=? AND leaf IS NULL LIMIT 1 OFFSET ${SLICE_SIZE}`).get(...keys);
      const repairs = tree.hasDirty(identity) && db.prepare(`SELECT 1 FROM memory_vector_nodes
        WHERE scope=? AND owner=? AND dirty=1 LIMIT 1 OFFSET ${REPAIR_BATCH}`).get(...keys);
      if (!backlog && !repairs) return;
    }

    const building = `building:${generation}:${randomUUID()}`;
    let expected = initial;
    let reclaim: ReturnType<typeof reclaimer> | undefined;
    let originals: ReturnType<typeof sourcePages> | undefined;
    let changes: ReturnType<typeof sourcePages> | undefined;
    let cursor: string | undefined;
    let builder: ReturnType<typeof warmLoader> | undefined;
    let sealed = !rebuildAll;
    const step = db.transaction(() => {
      // A different writer published or took over while we yielded.
      if (version(identity) !== expected) return true;
      if (rebuildAll && !builder) {
        if (!reclaim) {
          unmark.run(...keys);
          mark.run(...keys, building);
          expected = building;
          reclaim = reclaimer(identity);
        }
        if (!reclaim()) return false;
        builder = warmLoader(db, identity, model);
        originals = sourcePages(db, identity, "originals");
      }
      if (!tree.repair(identity, REPAIR_BATCH)) return false;
      // Apply backpressure to the reader. Each full cell is clustered in
      // its own transaction before another page of originals can arrive.
      if (builder?.flush()) return false;
      if (originals && builder) {
        // Do not enqueue our own embedding writes. Restore the marker before
        // committing so edits between slices, even behind the cursor, queue.
        unmark.run(...keys);
        const rows = originals(cursor, SLICE_SIZE);
        restore(identity, rows, builder);
        mark.run(...keys, building);
        cursor = rows.at(-1)?.seq;
        if (rows.length < SLICE_SIZE) originals = undefined;
        return false;
      }
      if (builder && !sealed) {
        sealed = builder.step();
        if (!sealed) return false;
      }
      if (pending.get(...keys)) {
        changes ??= sourcePages(db, identity, "pending");
        // Each restored entry leaves the queue. Restart at the head to also
        // pick up new edits whose IDs sort before the previous slice.
        restore(identity, changes(undefined, SLICE_SIZE));
        if (pending.get(...keys)) return false;
      }
      if (rebuildAll) {
        unmark.run(...keys);
        mark.run(...keys, generation);
      }
      return true;
    });
    return Object.assign(() => step.immediate(), { dispose: () => {
      builder?.dispose();
      builder = undefined;
    } });
  }

  const drain = db.transaction((identity: MemoryIdentity) => {
    let count = 0;
    if (!current(identity)) count = rebuild(identity);
    tree.repair(identity);
    if (pending.get(...key(identity))) count += consume(identity, "pending");
    return count;
  });

  return {
    writer() {
      let building: { identity: MemoryIdentity; loader: Loader } | undefined;
      let cold: { identity: MemoryIdentity; bulk: boolean } | undefined;
      return {
        write(identity: MemoryIdentity, rows: readonly Document[], register: (id: string, data?: Uint8Array) => void) {
          const owner = building?.identity ?? cold?.identity;
          if (owner && (owner.scope !== identity.scope || owner.scopeId !== identity.scopeId)) {
            throw new Error("批量向量写入不能跨作用域");
          }
          if (!owner && !ready(identity)) cold = { identity, bulk: rows.length >= BULK_THRESHOLD };
          if (!building && !cold) {
            tree.repair(identity);
            if (rows.length >= BULK_THRESHOLD) {
              // Own this scope until the transaction commits. Publish each
              // membership once with its leaf, skipping the per-row queue.
              unmark.run(...key(identity));
              building = { identity, loader: tree.bulk(identity, true) };
            }
          }
          const items = groups();
          for (const row of rows) {
            const vector = encode(model, row, items);
            register(row.id, vector && encodeVector(vector));
            if (!vector && !building && !cold) discard.run(row.id);
          }
          if (!cold) flush(identity, items, building?.loader);
        },
        finish() {
          if (cold) {
            if (cold.bulk) rebuild(cold.identity);
            cold = undefined;
          }
          if (!building) return;
          building.loader.finish();
          mark.run(...key(building.identity), generation);
          building = undefined;
        }
      };
    },
    prepareWarmup,
    current,
    ensure(identity: MemoryIdentity, stats?: VectorSearchStats) {
      if (current(identity) && !tree.hasDirty(identity) && !pending.get(...key(identity))) return;
      const large = db.prepare(`SELECT 1 FROM memories WHERE owner_id=? AND scope=? AND project_path IS ? AND bot_id IS ?
        LIMIT 1 OFFSET ${BULK_THRESHOLD - 1}`).get(identity.ownerId, identity.scope, identity.projectPath, identity.botId);
      const rebuilt = large ? withBulkCache(db, () => drain.immediate(identity)) : drain.immediate(identity);
      if (stats) stats.rebuilt += rebuilt;
    }
  };
}

export function vectorWriter(db: Database.Database, model: EmbeddingModel) {
  return vectorIndex(db, model).writer();
}

type Neighbor = { id: string; similarity: number; updatedAt: number; vector: Float32Array };
/** Bounded top K with a stable secondary order independent of tree traversal. */
function collect(bucket: Neighbor[], hit: Neighbor, limit: number) {
  const before = bucket.findIndex(other => hit.similarity > other.similarity ||
    (hit.similarity === other.similarity && (hit.updatedAt > other.updatedAt ||
      (hit.updatedAt === other.updatedAt && hit.id < other.id))));
  if (before < 0) {
    if (bucket.length < limit) bucket.push(hit);
  } else {
    bucket.splice(before, 0, hit);
    if (bucket.length > limit) bucket.pop();
  }
}

/** Many variants of one template can all get the same marginal score on
 * an unrelated question. When at least three other documents in this same
 * scope and source are near ties and strongly resemble this one, a weak
 * vector alone is inconclusive. Independent lexical hits and pins still
 * participate in ranking. Keep the raw vector API for index measurements. */
function distinctTopics(bucket: Neighbor[], ambiguous: Set<string>) {
  const result: Neighbor[] = [];
  for (const hit of bucket) {
    let ties = 0;
    if (hit.similarity < .60) for (const peer of bucket) {
      if (peer.similarity < hit.similarity - .08) break;
      if (peer !== hit && (cosine(hit.vector, peer.vector) ?? 0) >= .65 && ++ties >= 3) break;
    }
    // Always keep the strongest raw hit for comparison and explanation.
    // Whether it can support injection is a separate ranking decision.
    if (ties < 3 || (hit === bucket[0] && hit.similarity >= MIN_SIMILARITY)) {
      result.push(hit);
      if (ties >= 3) ambiguous.add(hit.id);
    }
    if (result.length === MEMORY_SEARCH_BUCKET) break;
  }
  return result;
}

export function vectorSearch(db: Database.Database, model: EmbeddingModel, input: string, stats?: VectorSearchStats, defer?: DeferWarmup) {
  const query = embedQuery(model, input);
  if (!query) return;
  const index = vectorIndex(db, model);
  return {
    ensure(identity: MemoryIdentity) {
      const step = defer && index.prepareWarmup(identity);
      if (step && defer) {
        defer(identity, step);
        return false;
      }
      index.ensure(identity, stats);
      return true;
    },
    query,
    nearest(identity: MemoryIdentity, documents?: Map<string, Float32Array>, ambiguous?: Set<string>) {
      // Check again in the read snapshot in case a concurrent writer has
      // already withdrawn this generation since ensure() returned.
      if (!index.current(identity)) return new Map<string, number>();
      // Only a passage reranker may request lower-scoring candidates. The
      // regular retrieval and benchmark paths keep their exact raw threshold.
      const floor = !documents ? MIN_SIMILARITY : shortTranslationQuery(input) ? .10 : .20;
      // Bounded headroom for an independent result just below a cluster.
      const limit = MEMORY_SEARCH_BUCKET + (ambiguous ? 16 : 0);
      const buckets: Record<"pinned" | "manual" | "automatic", Neighbor[]> = { pinned: [], manual: [], automatic: [] };
      vectorTree(db).search(identity, model.version, query, (bucket, id, updatedAt, vector) => {
        const similarity = cosine(query, vector);
        if (similarity !== undefined && similarity >= floor) {
          collect(buckets[bucket], { id, updatedAt, similarity, vector }, limit);
        }
      }, stats);
      const hits = Object.values(buckets).flatMap(rows => ambiguous ? distinctTopics(rows, ambiguous) : rows);
      if (documents) for (const hit of hits) documents.set(hit.id, hit.vector);
      return new Map(hits.map(hit => [hit.id, hit.similarity]));
    }
  };
}
