import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { MemoryCategory, MemoryUsageAction, MemoryUsageEntry, MemoryUsageQuery } from "@myagent/protocol-sdk";
import { accessibleSubject } from "./subject.js";

const USAGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const USAGE_MAX_PER_OWNER = 2000;
const PREVIEW_LIMIT = 160;

export interface RecordUsageInput {
  memoryId: string;
  memoryRevision: number;
  threadKind: "chat" | "task";
  threadId: string;
  turnId?: string;
  action: MemoryUsageAction;
  scope: "global" | "project" | "bot";
  category?: MemoryCategory;
  reason?: string;
  score?: number;
  createdAt?: number;
}

function clampPreview(content: string | null | undefined): string | undefined {
  if (!content) return undefined;
  const singleLine = content.replace(/\s+/gu, " ").trim();
  if (!singleLine) return undefined;
  return singleLine.length > PREVIEW_LIMIT ? `${singleLine.slice(0, PREVIEW_LIMIT - 1)}…` : singleLine;
}

function cleanReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  const trimmed = reason.trim();
  return trimmed ? trimmed.slice(0, 160) : undefined;
}

/** Initialize the usage audit table and its owner/thread/memory indexes.
 * Stores references and telemetry only — never raw memory plaintext. */
export function initializeUsageLog(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_usage_log (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      memory_revision INTEGER NOT NULL,
      thread_kind TEXT NOT NULL CHECK(thread_kind IN ('chat','task')),
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      action TEXT NOT NULL CHECK(action IN ('recalled','tool_read','auto_saved','auto_updated','tool_saved','tool_forgotten')),
      scope TEXT NOT NULL CHECK(scope IN ('global','project','bot')),
      category TEXT NOT NULL DEFAULT 'general',
      reason TEXT,
      score REAL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_usage_owner_time
      ON memory_usage_log(owner_id, created_at DESC, id);
    CREATE INDEX IF NOT EXISTS idx_memory_usage_thread
      ON memory_usage_log(owner_id, thread_kind, thread_id, created_at DESC, id);
    CREATE INDEX IF NOT EXISTS idx_memory_usage_memory
      ON memory_usage_log(owner_id, memory_id, created_at DESC);
  `);
}

/** Record confirmed memory read/write actions and update access telemetry on
 * read hits without mutating `updated_at` (preserving optimistic revisions). */
export function recordMemoryUsage(db: Database.Database, ownerId: string, entries: readonly RecordUsageInput[]): number {
  if (!entries.length) return 0;
  const now = Date.now();
  const insert = db.prepare(`
    INSERT INTO memory_usage_log
      (id, owner_id, memory_id, memory_revision, thread_kind, thread_id, turn_id, action, scope, category, reason, score, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const touchAccess = db.prepare(`
    UPDATE memories
    SET access_count = access_count + 1, last_accessed_at = max(COALESCE(last_accessed_at, 0), ?)
    WHERE id = ? AND owner_id = ? AND quarantined = 0
  `);
  const pruneOld = db.prepare("DELETE FROM memory_usage_log WHERE owner_id = ? AND created_at < ?");
  const pruneOverflow = db.prepare(`
    DELETE FROM memory_usage_log
    WHERE owner_id = ? AND id NOT IN (
      SELECT id FROM memory_usage_log WHERE owner_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
    )
  `);

  return db.transaction(() => {
    let written = 0;
    const touched = new Set<string>();
    for (const item of entries) {
      const ts = item.createdAt ?? now;
      const score = item.score !== undefined && Number.isFinite(item.score)
        ? Math.max(0, Math.min(10000, Math.round(item.score * 1000) / 1000))
        : null;
      insert.run(
        `memu_${randomUUID()}`,
        ownerId,
        item.memoryId,
        Math.max(0, Math.trunc(item.memoryRevision)),
        item.threadKind,
        item.threadId,
        item.turnId ? item.turnId.slice(0, 128) : null,
        item.action,
        item.scope,
        item.category ?? "general",
        cleanReason(item.reason) ?? null,
        score,
        ts
      );
      written++;
      if ((item.action === "recalled" || item.action === "tool_read") && !touched.has(item.memoryId)) {
        touched.add(item.memoryId);
        touchAccess.run(ts, item.memoryId, ownerId);
      }
    }
    pruneOld.run(ownerId, now - USAGE_RETENTION_MS);
    pruneOverflow.run(ownerId, ownerId, USAGE_MAX_PER_OWNER);
    return written;
  }).immediate();
}

interface RawUsageRow {
  id: string;
  memoryId: string;
  memoryRevision: number;
  threadKind: "chat" | "task";
  threadId: string;
  turnId: string | null;
  action: MemoryUsageAction;
  scope: "global" | "project" | "bot";
  category: MemoryCategory;
  reason: string | null;
  score: number | null;
  content: string | null;
  createdAt: number;
}

/** Return scoped usage logs for the authenticated owner. Live previews are
 * joined strictly from currently accessible rows so deleted text never leaks. */
export function queryMemoryUsage(
  db: Database.Database,
  ownerId: string,
  query: Omit<MemoryUsageQuery, "sessionId">
): { entries: MemoryUsageEntry[]; total: number } {
  const filters = ["u.owner_id = ?"];
  const args: (string | number)[] = [ownerId];
  if (query.threadKind && query.threadId) {
    filters.push("u.thread_kind = ? AND u.thread_id = ?");
    args.push(query.threadKind, query.threadId);
  }
  if (query.memoryId) {
    filters.push("u.memory_id = ?");
    args.push(query.memoryId);
  }
  if (query.action) {
    filters.push("u.action = ?");
    args.push(query.action);
  }
  const where = filters.join(" AND ");
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM memory_usage_log u WHERE ${where}`).get(...args) as { n: number }).n;
  const limit = Math.min(100, Math.max(1, query.limit ?? 50));
  const subject = accessibleSubject(db).replaceAll("memories.", "m.");
  const rows = db.prepare(`
    SELECT
      u.id, u.memory_id AS memoryId, u.memory_revision AS memoryRevision,
      u.thread_kind AS threadKind, u.thread_id AS threadId, u.turn_id AS turnId,
      u.action, u.scope, u.category, u.reason, u.score, u.created_at AS createdAt,
      CASE WHEN m.id IS NOT NULL AND m.quarantined = 0 AND ${subject} THEN m.content ELSE NULL END AS content
    FROM memory_usage_log u
    LEFT JOIN memories m ON m.id = u.memory_id AND m.owner_id = u.owner_id
    WHERE ${where}
    ORDER BY u.created_at DESC, u.id DESC
    LIMIT ?
  `).all(...args, limit) as RawUsageRow[];

  const entries: MemoryUsageEntry[] = rows.map(row => {
    const preview = clampPreview(row.content);
    return {
      id: row.id,
      memoryId: row.memoryId,
      memoryRevision: row.memoryRevision,
      threadKind: row.threadKind,
      threadId: row.threadId,
      ...(row.turnId ? { turnId: row.turnId } : {}),
      action: row.action,
      scope: row.scope,
      category: row.category,
      ...(row.reason ? { reason: row.reason } : {}),
      ...(row.score !== null ? { score: row.score } : {}),
      ...(preview ? { preview } : {}),
      createdAt: row.createdAt
    };
  });
  return { entries, total };
}

export function clearMemoryUsage(
  db: Database.Database,
  ownerId: string,
  target?: { threadKind?: "chat" | "task"; threadId?: string }
): { cleared: number } {
  return db.transaction(() => {
    if (target?.threadKind && target?.threadId) {
      db.prepare("DELETE FROM memory_usage_log WHERE owner_id = ? AND thread_kind = ? AND thread_id = ?")
        .run(ownerId, target.threadKind, target.threadId);
    } else {
      db.prepare("DELETE FROM memory_usage_log WHERE owner_id = ?").run(ownerId);
    }
    const cleared = (db.prepare("SELECT changes() AS n").get() as { n: number }).n;
    return { cleared };
  }).immediate();
}
