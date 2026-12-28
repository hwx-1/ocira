import type Database from "better-sqlite3";

// A device-local Bot may later be claimed by one account. Ownership of the
// Bot and of each memory must be checked independently at the point of use.
// Legacy Bots without a binding are still local to this device.
const binding = (id: string, owner: string) => `SELECT 1 FROM bots subject
  LEFT JOIN bot_cloud_state binding ON binding.bot_id=subject.id
  WHERE subject.id=${id} AND (binding.bot_id IS NULL OR
    (binding.deleted=0 AND (binding.owner='desktop' OR binding.owner=${owner})))`;

/** Import tools that only have the memory schema may inspect project and
 * personal records, but cannot establish access to any Bot. */
export function accessibleSubject(db: Database.Database) {
  const ready = db.prepare("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('bots','bot_cloud_state') HAVING count(*)=2");
  return ready.get()
    ? `(memories.scope!='bot' OR EXISTS(${binding("memories.bot_id", "memories.owner_id")}))`
    : "memories.scope!='bot'";
}

export function canUseMemoryBot(db: Database.Database, botId: string, owner: string): boolean {
  try {
    return Boolean(db.prepare(binding("?", "?")).get(botId, owner));
  } catch {
    return false;
  }
}
