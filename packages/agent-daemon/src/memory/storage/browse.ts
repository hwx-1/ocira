import type Database from "better-sqlite3";
import type { MemoryList, MemorySearch } from "@myagent/protocol-sdk";
import { accessibleSubject } from "./subject.js";
import { normalizeText } from "../../rag/lexical.js";
import { MEMORY_CONFLICT, MEMORY_SELECT, parseMemoryRow, type MemoryRow, type StoredMemoryRow } from "./records.js";

// Browse all states the current owner may manage. This is intentionally
// independent from agent recall, which excludes disabled and expired entries.
const archived = "EXISTS(SELECT 1 FROM project_memory_provenance p WHERE p.memory_id=memories.id AND p.superseded_at IS NOT NULL)";
const pageOrder = "ORDER BY pinned DESC, updated_at DESC, id LIMIT ?";
type Value = number | string;
type Input = MemoryList | MemorySearch;
type Project = (row: MemoryRow, evidenceOwner?: string) => MemoryRow;

export function memoryPage(db: Database.Database, owner: string, input: Input, project: Project) {
  const terms = ["memories.owner_id=?", "memories.quarantined=0", accessibleSubject(db)];
  const args: Value[] = [owner];
  const add = (sql: string, ...values: Value[]) => { terms.push(sql); args.push(...values); };
  if (input.projectPath !== undefined) add("memories.scope='project' AND memories.project_path=?", input.projectPath);
  if (input.botId !== undefined) add("memories.scope='bot' AND memories.bot_id=?", input.botId);
  const where = () => terms.join(" AND ");
  const count = (from = "memories") =>
    (db.prepare("SELECT count(*) AS n FROM " + from + " WHERE " + where()).get(...args) as { n: number }).n;
  const total = count();
  // Only rows with a recognized, single-valued claim can conflict. Avoid
  // evaluating a correlated conflict subquery for all imported documents.
  const conflicts = count(`project_memory_claims known CROSS JOIN memories
    ON memories.id=known.memory_id AND ${MEMORY_CONFLICT} IS NOT NULL`);
  if (input.scope) add("memories.scope=?", input.scope);
  if (input.pinned !== undefined) add("memories.pinned=?", Number(input.pinned));
  if (input.source) add("memories.source=?", input.source);
  if (input.category) add("memories.category=?", input.category);
  if (input.conflicted !== undefined) add(MEMORY_CONFLICT + (input.conflicted ? " IS NOT NULL" : " IS NULL"));
  const limit = input.limit ?? 30;
  let exact: number | undefined;
  if ("query" in input) {
    const beforeText = { terms: terms.length, args: args.length };
    // Treat SQL/FTS metacharacters as literals. Never match raw source IDs or
    // JSON evidence here: pre-filtering them could reveal an inaccessible hit.
    const words = new Set(normalizeText(input.query).split(/\s+/u));
    if (words.size > 100) throw new Error("搜索词过多，请缩短查询");
    for (const term of words) {
      add(`(instr(lower(content),?)>0 OR instr(lower(id||' '||coalesce(project_path,bot_id,'')),?)>0
        OR project_path IN (SELECT path FROM projects WHERE instr(lower(name),?)>0)
        OR bot_id IN (SELECT id FROM bots WHERE instr(lower(name),?)>0))`, term, term, term, term);
    }
    // For rare identifiers, one bounded ID scan can provide both the exact
    // count and the page. Avoid scanning every body again for each archive
    // bucket. For common words retain only the cursor, never an unbounded ID list.
    const hits = db.prepare("SELECT id FROM memories WHERE " + where() + " LIMIT ?").all(...args, limit + 1) as { id: string }[];
    if (hits.length <= limit) {
      exact = hits.length;
      terms.length = beforeText.terms;
      args.length = beforeText.args;
      add("memories.id IN (SELECT value FROM json_each(?))", JSON.stringify(hits.map(hit => hit.id)));
    }
  }
  const matches = exact ?? (terms.length === 2 ? total : count());
  const cursor = input.after && db.prepare(`SELECT pinned,updated_at AS revision,id,${archived} AS archived
    FROM memories WHERE id=? AND updated_at=? AND ${where()}`).get(input.after.id, input.after.revision, ...args) as
      { pinned: number; revision: number; id: string; archived: number } | undefined;
  if (input.after && !cursor) throw new Error("记忆列表已更新，请刷新后重试");

  const page: StoredMemoryRow[] = [];
  // Keep archived predecessors last. Never sort or materialize a whole
  // account in JavaScript, including when a title or a body is very long.
  for (let history = cursor?.archived ?? 0; history <= 1 && page.length <= limit && page.length < matches; history++) {
    let seek = "";
    const params = [...args];
    if (cursor && history === cursor.archived) {
      seek = " AND (pinned<? OR (pinned=? AND (updated_at<? OR (updated_at=? AND id>?))))";
      params.push(cursor.pinned, cursor.pinned, cursor.revision, cursor.revision, cursor.id);
    }
    const sql = `${MEMORY_SELECT} WHERE ${where()} AND ${archived}=${history}${seek} ${pageOrder}`;
    page.push(...db.prepare(sql).all(...params, limit + 1 - page.length) as StoredMemoryRow[]);
  }
  const proofOwner = db.prepare("SELECT evidence_owner AS owner FROM project_memory_provenance WHERE memory_id=?");
  const records = page.slice(0, limit).map(raw => {
    const proof = raw.evidenceJson ? proofOwner.get(raw.id) as { owner?: string } | undefined : undefined;
    return project(parseMemoryRow(raw), proof?.owner);
  });
  const last = records.at(-1);
  const next = page.length > limit && last ? { id: last.id, revision: last.updatedAt } : undefined;
  return { records, total, matches, conflicts, ...(next && { next }) };
}
