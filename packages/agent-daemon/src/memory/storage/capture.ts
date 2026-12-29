import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { MemoryCategory } from "@myagent/protocol-sdk";
import type { IndexDocument } from "./postings.js";
import { memoryContentKey, type MemoryIdentity } from "./records.js";
import { VECTOR_BATCH_SIZE } from "./vectors.js";

// 5 parameters per document + 14 common values = 914, safely below SQLite's
// 999 variable limit even on builds with a small host parameter budget.
const INSERT_ROWS = 180;

// Time-ordered UUIDv7 prefix for nearby B-tree writes. The random tail
// retains the 74 random bits and RFC variant from the source UUID.
function captureId() {
  const ms = Date.now().toString(16).padStart(12, "0");
  return `mem_${ms.slice(0, 8)}-${ms.slice(8)}-7${randomUUID().slice(15)}`;
}

export interface CaptureEntry {
  content: string;
  category?: MemoryCategory;
  importance?: number;
}

function clampImportance(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, Math.round(value * 100) / 100));
}

/** Write originals in the caller's transaction. Deduplicate within each
 * VALUES input before running the indexed anti-joins against earlier pages.
 * Keep all SQLite deletion guards active. RETURNING identifies exactly
 * which originals need an embedding and postings, independent of its order. */
export function captureWriter(
  db: Database.Database,
  identity: MemoryIdentity,
  source: { sourceTaskId?: string | null; sourceSessionId?: string | null },
  index: (rows: readonly IndexDocument[]) => void
) {
  const { ownerId, scope, projectPath, botId, scopeId } = identity;
  const now = Date.now();
  const pending = new Map<string, IndexDocument & { category: MemoryCategory; importance: number }>();
  const batch: IndexDocument[] = [];
  const insertedIds: string[] = [];
  let full: Database.Statement | undefined;
  let count = 0;
  const prepare = (n: number) => db.prepare(`
    WITH input(id, body, digest, cat, imp) AS (VALUES ${Array(n).fill("(?,?,?,?,?)").join(",")})
    INSERT INTO memories (id, owner_id, scope, project_path, bot_id, content, content_key, source,
      source_task_id, source_session_id, category, importance, created_at, updated_at)
    SELECT id, ?, ?, ?, ?, body, digest, 'automatic', ?, ?, cat, imp, ?, ? FROM input
    WHERE NOT EXISTS (SELECT 1 FROM memories WHERE owner_id=? AND scope=? AND project_path IS ?
      AND bot_id IS ? AND content_key=input.digest)
      AND NOT EXISTS (SELECT 1 FROM memory_tombstones WHERE scope=? AND scope_id=? AND content_key=input.digest)
    RETURNING id`);
  function flush() {
    if (!pending.size) return;
    const statement = pending.size === INSERT_ROWS ? (full ??= prepare(INSERT_ROWS)) : prepare(pending.size);
    const values: (string | number)[] = [];
    for (const [key, row] of pending) values.push(row.id, row.content, key, row.category, row.importance);
    const rows = statement.all(...values, ownerId, scope, projectPath, botId,
      source.sourceTaskId ?? null, source.sourceSessionId ?? null, now, now,
      ownerId, scope, projectPath, botId, scope, scopeId) as { id: string }[];
    const saved = rows.length === pending.size ? undefined : new Set(rows.map(row => row.id));
    for (const row of pending.values()) {
      if (saved && !saved.has(row.id)) continue;
      insertedIds.push(row.id);
      batch.push(row);
      if (batch.length === VECTOR_BATCH_SIZE) {
        index(batch);
        batch.length = 0;
      }
    }
    count += rows.length;
    pending.clear();
  }
  return {
    add(input: string | CaptureEntry) {
      const content = typeof input === "string" ? input : input.content;
      const category: MemoryCategory = typeof input === "string" ? "general" : (input.category ?? "general");
      const importance = typeof input === "string" ? 0.5 : clampImportance(input.importance);
      const key = memoryContentKey(content);
      if (pending.has(key)) return;
      pending.set(key, { id: captureId(), scope, content, source: "automatic", pinned: false, category, importance });
      if (pending.size === INSERT_ROWS) flush();
    },
    finish() {
      flush();
      if (batch.length) index(batch);
      return count;
    },
    insertedIds() {
      return insertedIds;
    }
  };
}
