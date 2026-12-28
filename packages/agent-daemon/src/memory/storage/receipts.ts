import { hash } from "node:crypto";
import type { DaemonDatabase } from "../../db/sqlite.js";
import type { MemoryRow } from "./records.js";

type WriteResult = MemoryRow | { rejected: true } | { deleted: true };
type Receipt = { digest: string; record: string | null; version: number | null; outcome: "saved" | "rejected" | "deleted" };

/** The operation and its receipt commit together. Never cache a response body:
 * a retry must still own the same record revision, even after a restart. */
export function memoryWrite(db: DaemonDatabase, method: string, input: { requestId: string; sessionId?: string }, write: () => WriteResult) {
  const owner = db.memory.currentOwner();
  // The session fence is checked before entering the transaction. It can
  // change at a restart, while the same owner's operation stays idempotent.
  const { sessionId: _, ...intent } = input;
  const digest = hash("sha256", JSON.stringify([method, intent]), "hex");
  return db.db.transaction((): WriteResult => {
    const prior = db.db.prepare(`SELECT digest,record,version,outcome FROM memory_write_receipts
      WHERE owner=? AND request_id=?`).get(owner, input.requestId) as Receipt | undefined;
    if (prior) {
      if (prior.digest !== digest) throw new Error("记忆请求编号已用于其他操作");
      if (prior.outcome === "rejected") return { rejected: true };
      if (prior.outcome === "deleted") return { deleted: true };
      const current = prior.record && db.getMemory(prior.record);
      if (!current || current.updatedAt !== prior.version || current.provenance?.supersededAt != null) {
        throw new Error("这条记忆已经变更或不可用，请刷新后核对");
      }
      return current;
    }
    const result = write();
    const saved = "id" in result ? result : undefined;
    db.db.prepare(`INSERT INTO memory_write_receipts(owner,request_id,digest,record,version,outcome)
      VALUES(?,?,?,?,?,?)`).run(owner, input.requestId, digest, saved?.id ?? null, saved?.updatedAt ?? null,
      saved ? "saved" : "deleted" in result ? "deleted" : "rejected");
    return result;
  }).immediate();
}
