import type Database from "better-sqlite3";
import type { CloudHistoryChange } from "@myagent/protocol-sdk";

type Change<K extends CloudHistoryChange = CloudHistoryChange> = K extends unknown ? Omit<K, "seq"> : never;

export function recordChange(db: Database.Database, change: Change) {
  if (!db.inTransaction) throw new Error("历史变更必须与本地操作一起提交");
  const { kind, localId, ...payload } = change;
  db.prepare("INSERT INTO history_changes(kind, local_id, payload) VALUES (?,?,?)")
    .run(kind, localId, JSON.stringify(payload));
}

export function recordRewrite(db: Database.Database, localId: string, fromRound: number,
  fromSeq: number, preserveOperations: boolean, legacy = false) {
  const { throughSeq } = db.prepare("SELECT COALESCE(MAX(seq),0) throughSeq FROM task_events WHERE task_id=?")
    .get(localId) as { throughSeq: number };
  // The approval is an immutable operation record. Retire its presentation
  // before an edit can remove the only event linking it to a particular turn.
  const decisions = db.prepare(`SELECT id FROM approvals WHERE task_id=? AND (? OR id IN (
    SELECT json_extract(event_json,'$.approvalId') FROM task_events WHERE task_id=?
      AND seq BETWEEN ? AND ? AND json_valid(event_json)
      AND (?=0 OR recalled_at IS NOT NULL)))`)
    .all(localId, Number(!legacy && fromRound === 1), localId, fromSeq, throughSeq, Number(legacy)) as { id: string }[];
  const retire = db.prepare("INSERT OR IGNORE INTO history_retired_approvals(task_id,approval_id) VALUES (?,?)");
  for (const decision of decisions) retire.run(localId, decision.id);
  recordChange(db, { kind: "rewrite", localId, fromRound, fromSeq, throughSeq, preserveOperations,
    resolveLegacyBoundary: legacy && fromRound > 1, approvalIds: decisions.map(row => row.id) });
}

// A pre-revision installation may already have uploaded rows which no longer exist.
// Reconcile only resources previously synced by this account. Never infer a task
// recall merely because the local replay buffer has been trimmed.
export function reconcileLegacy(db: Database.Database, scope: string, account: {
  conversations: Record<string, unknown>; tasks: Record<string, unknown>; followUps: Record<string, string>;
}) {
  db.transaction(() => {
    if (!db.prepare("INSERT OR IGNORE INTO history_reconciliations(scope) VALUES (?)").run(scope).changes) return;
    const max = (db.prepare("SELECT seq FROM sqlite_sequence WHERE name='chat_messages'").get() as {seq:number} | undefined)?.seq ?? 0;
    const select = db.prepare(`SELECT id FROM chat_messages WHERE session_id=? AND id>=?
      AND named_agent_owner IS NULL ORDER BY id LIMIT 500`);
    for (const localId of Object.keys(account.conversations)) {
      if (!db.prepare("SELECT 1 FROM chat_sessions WHERE id=? AND group_id IS NULL").get(localId)) continue;
      for (let fromId = 1; fromId <= max;) {
        const keep = (select.all(localId, fromId) as { id:number }[]).map(r => r.id);
        const throughId = keep.length === 500 ? keep[499] : max;
        recordChange(db, { kind: "messages", localId, fromId, throughId, keep });
        fromId = throughId + 1;
      }
    }
    for (const localId of Object.keys(account.tasks)) {
      const marker = db.prepare(`SELECT MIN(json_extract(event_json,'$.round')) AS firstRound
        FROM task_events WHERE task_id=? AND json_valid(event_json)
        AND json_extract(event_json,'$.type') IN ('task.round_recalled','task.turn_edited')`).get(localId) as { firstRound: number | null };
      if (marker.firstRound) {
        // Old edits physically removed their original boundary. Let the relay
        // resolve it from the old follow-up, and re-send retained local events.
        recordRewrite(db, localId, marker.firstRound, 0, true, true);
      }
    }
    for (const key of Object.keys(account.followUps)) {
      const localId = key.slice(0, key.lastIndexOf(":"));
      const followUpId = Number(key.slice(key.lastIndexOf(":") + 1));
      if (Number.isSafeInteger(followUpId) && followUpId > 0 &&
          !db.prepare("SELECT 1 FROM task_followups WHERE task_id=? AND id=?").get(localId, followUpId)) {
        recordChange(db, { kind: "followUp", localId, followUpId });
      }
    }
  })();
}

export function readChanges(db: Database.Database, after: number, owns: (change: CloudHistoryChange) => boolean) {
  const changes: CloudHistoryChange[] = [];
  const rows = db.prepare("SELECT * FROM history_changes WHERE seq>? ORDER BY seq").iterate(after);
  for (const row of rows as Iterable<{ seq: number; kind: string; local_id: string; payload: string }>) {
    const change = { ...JSON.parse(row.payload), seq: row.seq, kind: row.kind, localId: row.local_id };
    if (owns(change)) changes.push(change);
    if (changes.length >= 50) break;
  }
  return changes;
}
