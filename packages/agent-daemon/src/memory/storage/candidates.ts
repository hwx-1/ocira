import type Database from "better-sqlite3";
import type { EmbeddingModel } from "../../rag/vector.js";
import { vectorSearch } from "./vectors.js";
import {
  MAX_PROJECT_MEMORY_RULES,
  MEMORY_PROJECT_RULE_KEY,
  MEMORY_REPLY_KEY,
  MEMORY_SEARCH_BUCKET,
  memorySearchQuery
} from "../search.js";
import { ACTIVE_MEMORY, MEMORY_SELECT, type MemoryRow, type StoredMemoryRow, parseMemoryRow, memoryContextIdentities } from "./records.js";

/** Both retrieval channels search the full authorized scope. Join hits with
 * policy and fallback records in one snapshot before handing off to ranking. */
export function memoryContextCandidates(db: Database.Database, projectPath?: string, botId?: string,
  options?: { projectOnly?: boolean; query?: string }, model?: EmbeddingModel): (MemoryRow & { similarity?: number })[] {
  const where = "WHERE scope = ? AND project_path IS ? AND bot_id IS ? AND " + ACTIVE_MEMORY;
  const identities = memoryContextIdentities(projectPath, botId)
    .filter(({ scope }) => !options?.projectOnly || scope === "project");
  if (!identities.length) return [];
  const vectors = model && options?.query ? vectorSearch(db, model, options.query) : undefined;
  if (vectors) for (const identity of identities) vectors.ensure(identity);
  const semantic = vectors && db.prepare(`${MEMORY_SELECT} ${where} AND id IN (SELECT value FROM json_each(?))`);
  const pinned = db.prepare(`${MEMORY_SELECT} ${where} AND pinned = 1 ORDER BY updated_at DESC, id LIMIT ${MEMORY_SEARCH_BUCKET}`);
  const unpinned = db.prepare(`${MEMORY_SELECT} ${where} AND pinned = 0 AND source = ? ORDER BY updated_at DESC, id LIMIT ${MEMORY_SEARCH_BUCKET}`);
  const special = db.prepare(`
    ${MEMORY_SELECT} ${where}
      AND id IN (SELECT memory_id FROM memory_search_terms WHERE scope = ? AND scope_id = ? AND term = ?)
    ORDER BY updated_at DESC, id LIMIT ?`);
  const keys = memorySearchQuery(options?.query).keys;
  // Probe the primary key once per feature. Very frequent terms must not
  // expand into a scope-wide join. The recent buckets and vector channel
  // supply independent candidates, all rescored against the complete query.
  const postings = keys.length ? db.prepare(`
    SELECT memory_id FROM memory_search_terms
    WHERE scope=? AND scope_id=? AND term=? ORDER BY memory_id DESC LIMIT ?`) : undefined;
  const limit = Math.min(256, Math.floor(4096 / Math.max(1, keys.length)));
  // Pin join order. After ANALYZE SQLite can otherwise walk the scope first.
  const ranked = keys.length ? db.prepare(`
    WITH ranked AS (
      SELECT m.id, ROW_NUMBER() OVER (
        PARTITION BY m.pinned, CASE WHEN m.pinned = 0 THEN m.source END
        ORDER BY hits.value DESC, m.updated_at DESC, m.id
      ) ordinal
      FROM json_each(?) hits CROSS JOIN memories m ON m.id = hits.key
      WHERE m.scope = ? AND m.project_path IS ? AND m.bot_id IS ?
        AND NOT EXISTS (SELECT 1 FROM project_memory_provenance e WHERE e.memory_id=m.id AND e.superseded_at IS NOT NULL)
    )
    ${MEMORY_SELECT} ${where} AND id IN (SELECT id FROM ranked WHERE ordinal <= ${MEMORY_SEARCH_BUCKET})
  `) : undefined;
  return db.transaction(() => identities.flatMap(identity => {
    const { scope, scopeId, projectPath, botId } = identity;
    const args = [scope, projectPath, botId] as const;
    const hits = vectors?.nearest(identity);
    const lexical = new Map<string, number>();
    if (postings) for (const [term, weight] of keys) {
      for (const { memory_id } of postings.iterate(scope, scopeId, term, limit) as Iterable<{ memory_id: string }>) {
        lexical.set(memory_id, (lexical.get(memory_id) ?? 0) + weight);
      }
    }
    const rows = [
      ...(scope === "project" ? special.all(...args, scope, scopeId, MEMORY_PROJECT_RULE_KEY, MAX_PROJECT_MEMORY_RULES + 1) : []),
      ...(scope === "global" ? special.all(...args, scope, scopeId, MEMORY_REPLY_KEY, 8) : []),
      ...(lexical.size && ranked ? ranked.all(JSON.stringify(Object.fromEntries(lexical)), ...args, ...args) : []),
      ...(hits?.size && semantic ? semantic.all(...args, JSON.stringify([...hits.keys()])) : []),
      ...pinned.all(...args),
      ...unpinned.all(...args, "manual"),
      ...unpinned.all(...args, "automatic")
    ] as StoredMemoryRow[];
    return [...new Map(rows.map(row => [row.id, row])).values()].map(row => {
      const similarity = hits?.get(row.id);
      const parsed = parseMemoryRow(row);
      return similarity === undefined ? parsed : { ...parsed, similarity };
    });
  }))();
}
