import type Database from "better-sqlite3";

/** Stop after the requested number of authorized rows, even when all newer
 * rows belong to a different project. Local queries keep their SQL LIMIT. */
export function listVisible<Row>(db: Database.Database, sql: string, args: unknown[],
  limit: number, visible?: (row: Row) => boolean): Row[] {
  if (!visible) return db.prepare(sql + " LIMIT ?").all(...args, limit) as Row[];
  const count = Math.max(1, Math.min(2000, Math.trunc(limit) || 1));
  const result: Row[] = [];
  for (const row of db.prepare(sql).iterate(...args) as Iterable<Row>) {
    if (!visible(row)) continue;
    result.push(row);
    if (result.length === count) break;
  }
  return result;
}
