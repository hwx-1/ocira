import type Database from "better-sqlite3";
import {
  MAX_PROJECT_MEMORY_RULES,
  MEMORY_PROJECT_RULE_KEY,
  MEMORY_REPLY_KEY,
  MEMORY_SEARCH_BUCKET,
  memorySearchQuery
} from "../search.js";
import { MEMORY_SELECT, type MemoryRow, type StoredMemoryRow, parseMemoryRow, memoryContextIdentities } from "./records.js";

/** Each scope ranks all term hits before applying its independent limits. */
export function memoryContextCandidates(db: Database.Database, projectPath?: string, botId?: string, options?: { projectOnly?: boolean; query?: string }): MemoryRow[] {
  const active = "NOT EXISTS (SELECT 1 FROM project_memory_provenance e WHERE e.memory_id=memories.id AND e.superseded_at IS NOT NULL)";
  const where = "WHERE scope = ? AND project_path IS ? AND bot_id IS ? AND " + active;
  const identities = memoryContextIdentities(projectPath, botId)
    .filter(({ scope }) => !options?.projectOnly || scope === "project");
  if (!identities.length) return [];
  const pinned = db.prepare(`${MEMORY_SELECT} ${where} AND pinned = 1 ORDER BY updated_at DESC, id LIMIT ${MEMORY_SEARCH_BUCKET}`);
  const unpinned = db.prepare(`${MEMORY_SELECT} ${where} AND pinned = 0 AND source = ? ORDER BY updated_at DESC, id LIMIT ${MEMORY_SEARCH_BUCKET}`);
  const special = db.prepare(`
    ${MEMORY_SELECT} ${where}
      AND id IN (SELECT memory_id FROM memory_search_terms WHERE scope = ? AND scope_id = ? AND term = ?)
    ORDER BY updated_at DESC, id LIMIT ?`);
  const keys = memorySearchQuery(options?.query).keys;
  const ranked = keys.length ? db.prepare(`
    WITH hits AS (
      SELECT t.memory_id, SUM(CAST(json_extract(q.value, '$[1]') AS INTEGER)) AS relevance
      FROM json_each(?) q JOIN memory_search_terms t
        ON t.scope = ? AND t.scope_id = ? AND t.term = json_extract(q.value, '$[0]')
      GROUP BY t.memory_id
    ), ranked AS (
      SELECT m.id, ROW_NUMBER() OVER (
        PARTITION BY m.pinned, CASE WHEN m.pinned = 0 THEN m.source END
        ORDER BY hits.relevance DESC, m.updated_at DESC, m.id
      ) ordinal
      FROM hits JOIN memories m ON m.id = hits.memory_id
      WHERE m.scope = ? AND m.project_path IS ? AND m.bot_id IS ?
        AND NOT EXISTS (SELECT 1 FROM project_memory_provenance e WHERE e.memory_id=m.id AND e.superseded_at IS NOT NULL)
    )
    ${MEMORY_SELECT} ${where} AND id IN (SELECT id FROM ranked WHERE ordinal <= ${MEMORY_SEARCH_BUCKET})
  `) : undefined;
  const query = JSON.stringify(keys);
  return identities.flatMap(({ scope, scopeId, projectPath, botId }) => {
    const args = [scope, projectPath, botId] as const;
    const rows = [
      ...(scope === "project" ? special.all(...args, scope, scopeId, MEMORY_PROJECT_RULE_KEY, MAX_PROJECT_MEMORY_RULES + 1) : []),
      ...(scope === "global" ? special.all(...args, scope, scopeId, MEMORY_REPLY_KEY, 8) : []),
      ...(ranked?.all(query, scope, scopeId, ...args, ...args) ?? []),
      ...pinned.all(...args),
      ...unpinned.all(...args, "manual"),
      ...unpinned.all(...args, "automatic")
    ] as StoredMemoryRow[];
    return [...new Map(rows.map(row => [row.id, parseMemoryRow(row)])).values()];
  });
}
