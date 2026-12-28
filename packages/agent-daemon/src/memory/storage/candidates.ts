import type Database from "better-sqlite3";
import type { DeferWarmup } from "./warmup.js";
import { MIN_SIMILARITY, type EmbeddingModel } from "../../rag/vector.js";
import { topicMatcher } from "./semantic.js";
import { vectorSearch } from "./vectors.js";
import { postingReader } from "./postings.js";
import {
  MAX_PROJECT_MEMORY_RULES,
  MEMORY_SEARCH_BUCKET,
  memorySearchQuery
} from "../search.js";
import {
  ACTIVE_MEMORY, MEMORY_BY_ID, MEMORY_FROM_IDS, MEMORY_SELECT, type MemoryIdentity, type MemoryRow, type StoredMemoryRow,
  parseMemoryRow, memoryContextIdentities
} from "./records.js";

const where = "WHERE owner_id = ? AND scope = ? AND project_path IS ? AND bot_id IS ? AND " + ACTIVE_MEMORY;

/** Source precedes timestamp in the unpinned index. Read a bounded window
 * from each source, even when the caller wants a single chronological list. */
function recentReader(db: Database.Database) {
  const pinned = db.prepare(`${MEMORY_SELECT} INDEXED BY idx_memories_pinned
    ${where} AND pinned = 1 ORDER BY updated_at DESC, id LIMIT ${MEMORY_SEARCH_BUCKET}`);
  const unpinned = db.prepare(`${MEMORY_SELECT} INDEXED BY idx_memories_context_source
    ${where} AND pinned = 0 AND source = ? ORDER BY updated_at DESC, id LIMIT ${MEMORY_SEARCH_BUCKET}`);
  return ({ ownerId, scope, projectPath, botId }: MemoryIdentity) => {
    const args = [ownerId, scope, projectPath, botId] as const;
    return {
      pinned: pinned.all(...args) as StoredMemoryRow[],
      ordinary: [...unpinned.all(...args, "manual"), ...unpinned.all(...args, "automatic")] as StoredMemoryRow[]
    };
  };
}

/** Both retrieval channels search the full authorized scope. Join hits with
 * policy and fallback records in one snapshot before handing off to ranking. */
export function memoryContextCandidates(db: Database.Database, projectPath?: string, botId?: string,
  options?: { projectOnly?: boolean; query?: string }, model?: EmbeddingModel, ownerId = "desktop", defer?: DeferWarmup): (MemoryRow & { similarity?: number })[] {
  const identities = memoryContextIdentities(projectPath, botId, ownerId)
    .filter(({ scope }) => !options?.projectOnly || scope === "project");
  if (!identities.length) return [];
  const vectors = model && options?.query ? vectorSearch(db, model, options.query, undefined, defer) : undefined;
  const match = vectors && model && options?.query ? topicMatcher(model, vectors.query, options.query) : undefined;
  const cold = new Set(identities.filter(identity => vectors && !vectors.ensure(identity)));
  const semantic = vectors && db.prepare(`${MEMORY_FROM_IDS} ${where}`);
  const recent = recentReader(db);
  const special = db.prepare(`
    WITH requested(memory_id,stamp) AS (
      SELECT memory_id,stamp FROM memory_priority WHERE scope=? AND owner=?
    )
    ${MEMORY_BY_ID} ${where}
    ORDER BY requested.stamp DESC, requested.memory_id LIMIT ?`);
  const keys = memorySearchQuery(options?.query).keys;
  // Probe the primary key once per feature. Very frequent terms must not
  // expand into a scope-wide join. The recent buckets and vector channel
  // supply independent candidates, all rescored against the complete query.
  const postings = keys.length ? postingReader(db) : undefined;
  const limit = Math.min(256, Math.floor(4096 / Math.max(1, keys.length)));
  // Pin join order. After ANALYZE SQLite can otherwise walk the scope first.
  const ranked = keys.length ? db.prepare(`
    WITH requested(memory_id, ordinal) AS (
      SELECT m.id, ROW_NUMBER() OVER (
        PARTITION BY m.pinned, CASE WHEN m.pinned = 0 THEN m.source END
        ORDER BY hits.value DESC, m.updated_at DESC, m.id
      ) ordinal
      FROM json_each(?) hits CROSS JOIN memories m ON m.id = hits.key
      WHERE m.quarantined=0 AND m.memory_state='active' AND (m.valid_until IS NULL OR m.valid_until>unixepoch('subsec')*1000)
        AND m.owner_id = ? AND m.scope = ? AND m.project_path IS ? AND m.bot_id IS ?
        AND NOT EXISTS (SELECT 1 FROM project_memory_provenance e WHERE e.memory_id=m.id AND e.superseded_at IS NOT NULL)
    )
    ${MEMORY_BY_ID} ${where} AND requested.ordinal <= ${MEMORY_SEARCH_BUCKET}
  `) : undefined;
  return db.transaction(() => identities.flatMap(identity => {
    const { scope, scopeId, projectPath, botId } = identity;
    const args = [ownerId, scope, projectPath, botId] as const;
    const documents = match && new Map<string, Float32Array>();
    const ambiguous = new Set<string>();
    const hits = cold.has(identity) ? undefined : vectors?.nearest(identity, documents, ambiguous);
    const shortlist = match && hits && new Set([...hits].sort((a, b) => b[1] - a[1]).slice(0, 16).map(([id]) => id));
    const lexical = new Map<string, number>();
    const common = new Set<string>();
    if (postings) for (const [term, weight] of keys) {
      const matches = postings(identity, term, limit);
      // A single common term can fill the entire candidate window. Break
      // equal-weight ties in favour of rarer terms before the SQL limit.
      const frequent = matches.length >= MEMORY_SEARCH_BUCKET;
      for (const { memory_id } of matches) {
        const prior = lexical.get(memory_id);
        if (!frequent) common.delete(memory_id);
        else if (prior === undefined) common.add(memory_id);
        lexical.set(memory_id, (prior ?? 0) + weight * (frequent ? .75 : 1));
      }
    }
    const { pinned, ordinary } = recent(identity);
    const rows = [
      ...(scope === "project" ? special.all(scope, scopeId, ...args, MAX_PROJECT_MEMORY_RULES + 1) : []),
      ...(scope === "global" ? special.all(scope, scopeId, ...args, 8) : []),
      ...(lexical.size && ranked ? ranked.all(JSON.stringify(Object.fromEntries(lexical)), ...args, ...args) : []),
      ...(hits?.size && semantic ? semantic.all(JSON.stringify([...hits.keys()]), ...args) : []),
      ...pinned,
      ...ordinary
    ] as StoredMemoryRow[];
    return [...new Map(rows.map(row => [row.id, row])).values()].map(row => {
      const similarity = hits?.get(row.id);
      const parsed = parseMemoryRow(row);
      const candidate = common.has(row.id) ? { ...parsed, commonTermsOnly: true as const } : parsed;
      if (similarity === undefined) return candidate;
      const document = shortlist?.has(row.id) && documents?.get(row.id);
      const topicSimilarity = ambiguous.has(row.id) ? null : document ? match?.(parsed.content, similarity, document) : undefined;
      if (topicSimilarity === null) return similarity >= MIN_SIMILARITY
        ? { ...candidate, similarity, semanticSuppressed: true as const } : candidate;
      if (similarity < MIN_SIMILARITY && !topicSimilarity) return candidate;
      return { ...candidate, ...(similarity >= MIN_SIMILARITY && { similarity }), ...(topicSimilarity && { topicSimilarity }) };
    });
  }))();
}

/** A broken derived table must not take the rest of the task down. A bounded
 * recent window can still be matched by the same ranking and policy filters. */
export function basicMemoryCandidates(db: Database.Database, projectPath: string | undefined, botId: string | undefined,
  options: { projectOnly?: boolean } | undefined, ownerId: string): (MemoryRow & { similarity?: number })[] {
  const recent = recentReader(db);
  const identities = memoryContextIdentities(projectPath, botId, ownerId).filter(i => !options?.projectOnly || i.scope === "project");
  return db.transaction(() => identities.flatMap(identity => {
    const { pinned, ordinary } = recent(identity);
    // Match SQLite's BINARY tiebreaker, including non-ASCII IDs.
    ordinary.sort((a, b) => b.updatedAt - a.updatedAt || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
    return [...pinned, ...ordinary.slice(0, MEMORY_SEARCH_BUCKET)].map(parseMemoryRow);
  }))();
}
