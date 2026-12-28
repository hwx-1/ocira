import { createHash } from "node:crypto";
import type { MemoryClearPreview } from "@myagent/protocol-sdk";
import type { DaemonDatabase } from "../../db/sqlite.js";
import { accessibleSubject } from "./subject.js";
import { deleteMemorySet } from "./deletion.js";
import { memoryContentKey, memoryIdentity, type MemoryScopeInput } from "./records.js";

function target(storage: DaemonDatabase, path?: string) {
  const owner = storage.memory.currentOwner();
  const where = `owner_id=? AND quarantined=0 AND ${accessibleSubject(storage.db)}` + (path ? " AND scope='project' AND project_path=?" : "");
  const args = path ? [owner, path] : [owner];
  return { owner, where, args };
}

/** Bind confirmation to a stable set, not the count alone. No plaintext
 * or file path is exposed by the response. */
export function previewClear(storage: DaemonDatabase, path?: string): MemoryClearPreview {
  const { where, args } = target(storage, path);
  const revision = createHash("sha256").update(JSON.stringify(args));
  const rows = storage.db.prepare(`SELECT id,updated_at AS stamp FROM memories WHERE ${where} ORDER BY id`);
  let count = 0;
  for (const row of rows.iterate(...args) as Iterable<{ id: string; stamp: number }>) {
    revision.update(JSON.stringify([row.id, row.stamp]));
    count++;
  }
  return { count, revision: revision.digest("hex") };
}

/** Called inside memoryWrite's immediate transaction. Check again *after*
 * acquiring the write lock. Deleting a scope never changes a policy epoch. */
export function clearMemories(storage: DaemonDatabase, expected: string, path?: string) {
  const db = storage.db;
  if (!db.inTransaction) throw new Error("清空操作缺少事务");
  const preview = previewClear(storage, path);
  if (preview.revision !== expected) throw new Error("清空范围内的记忆已有变化，请重新确认");
  const { where, args, owner } = target(storage, path);
  const partitions = db.prepare(`SELECT DISTINCT scope,project_path AS projectPath,bot_id AS botId
    FROM memories WHERE ${where}`).all(...args) as MemoryScopeInput[];
  // Remove pending suggestions that would reproduce a deleted body, while
  // leaving independent, unreviewed proposals alone.
  const present = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  const seen = db.prepare("SELECT 1 FROM memories WHERE owner_id=? AND scope='project' AND project_path=? AND content_key=? AND quarantined=0 LIMIT 1");
  for (const [table, column, pending] of [
    ["memory_candidates", "project_path", "state='pending'"],
    ["memory_summary_reviews", "path", "pending=1"]
  ]) {
    if (!present.get(table)) continue;
    const candidates = db.prepare(`SELECT id,content,${column} AS projectPath FROM ${table}
      WHERE owner=? AND ${pending} AND (? IS NULL OR ${column}=?)`).all(owner, path ?? null, path ?? null) as { id: string; projectPath: string; content: string }[];
    const remove = db.prepare(`DELETE FROM ${table} WHERE id=? AND owner=? AND ${pending}`);
    for (const row of candidates) {
      if (seen.get(owner, row.projectPath, memoryContentKey(row.content))) remove.run(row.id, owner);
    }
  }
  if (deleteMemorySet(db, where, args) !== preview.count) throw new Error("记忆清空数量不一致，已取消本次操作");
  for (const row of partitions) {
    const { scope, scopeId } = memoryIdentity(row, owner);
    db.prepare("DELETE FROM memory_vector_nodes WHERE scope=? AND owner=?").run(scope, scopeId);
    db.prepare("DELETE FROM memory_vector_state WHERE scope=? AND owner=?").run(scope, scopeId);
  }
  return { deleted: true as const };
}
