import { CloudHistoryChangeSchema, type CloudHistoryChange, type CloudSyncBatchRequest } from "@myagent/protocol-sdk";
import { CloudApiError } from "../auth/service.js";
import type { RelayQuery } from "../db/index.js";

async function applyChange(db: RelayQuery, userId: string, deviceId: string,
  change: CloudHistoryChange, conversationId: (id: string) => string) {
  if (change.kind === "messages") {
    const id = conversationId(change.localId);
    // Only numeric desktop keys belong to this SQLite range. Cloud-created messages survive.
    const removed = await db.query<{ message_key: string }>(
      `DELETE FROM chat_messages WHERE user_id=$1 AND conversation_id=$2 AND device_id=$3
       AND CASE WHEN message_key ~ '^[0-9]+$' THEN message_key::numeric END BETWEEN $4 AND $5
       AND NOT (message_key = ANY($6::text[])) RETURNING message_key`,
      [userId, id, deviceId, change.fromId, change.throughId, (change.keep ?? []).map(String)]
    );
    if (change.resetTitle) {
      await db.query("UPDATE chat_conversations SET title='新对话' WHERE user_id=$1 AND id=$2 AND updated_by='desktop'", [userId, id]);
    }
    if (removed.length) {
      await db.query(`UPDATE cloud_attachments SET conversation_id=NULL, message_key=NULL, updated_at=$4
        WHERE user_id=$1 AND conversation_id=$2 AND message_key = ANY($3::text[])`,
        [userId, id, removed.map(row => row.message_key), Date.now()]);
      await db.query(`UPDATE chat_conversations SET last_message_at=(
        SELECT MAX(created_at) FROM chat_messages WHERE conversation_id=$2 AND user_id=$1)
        WHERE user_id=$1 AND id=$2`, [userId, id]);
    }
    return;
  }
  const key = [userId, deviceId, change.localId];
  const where = "user_id=$1 AND device_id=$2 AND task_id=$3";
  if (change.kind === "followUp") {
    const args = [...key, String(change.followUpId)];
    await db.query(`DELETE FROM cloud_task_followups WHERE ${where} AND local_id=$4`, args);
    await db.query(`DELETE FROM cloud_task_events WHERE ${where}
      AND event_json::jsonb->>'type'='task.follow_up_queued'
      AND event_json::jsonb->>'followUpId'=$4`, args);
    return;
  }

  if (change.approvalIds?.length) {
    await db.query(`UPDATE cloud_task_approvals SET hidden_at=$5 WHERE ${where}
      AND approval_id=ANY($4::text[]) AND hidden_at IS NULL`, [...key, change.approvalIds, Date.now()]);
  }
  let fromSeq = change.fromSeq;
  if (change.resolveLegacyBoundary && change.fromRound > 1) {
    const [boundary] = await db.query<{ first: string | null }>(
      `SELECT MIN(seq) AS first FROM cloud_task_events WHERE ${where}
       AND event_json::jsonb->>'type'='task.follow_up' AND event_json::jsonb->>'round'=$4`,
      [...key, String(change.fromRound)]);
    // No evidence of a boundary in a trimmed history. Do not guess a range.
    fromSeq = boundary.first == null ? Number.MAX_SAFE_INTEGER : Number(boundary.first);
  }
  if (change.fromRound === 1) {
    await db.query(`UPDATE cloud_tasks SET prompt='', title=NULL, attachment_ids='[]',
      last_conversation_at=NULL WHERE ${where}`, key);
  }
  await db.query(`DELETE FROM cloud_task_rounds WHERE ${where} AND round >= $4`, [...key, change.fromRound]);
  // A queued question can precede the previous answer. Preserve the same operation
  // receipts and already consumed turns as the SQLite recall transaction.
  await db.query(`DELETE FROM cloud_task_events e WHERE ${where} AND seq <= $5
    AND (seq >= $4 OR ($6 AND event_json::jsonb->>'type'='task.follow_up_queued'
      AND event_json::jsonb->>'followUpId' IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM cloud_task_events earlier WHERE ${where} AND earlier.seq < $4
        AND earlier.event_json::jsonb->>'type'='task.follow_up'
        AND earlier.event_json::jsonb->>'followUpId'=e.event_json::jsonb->>'followUpId')))
    AND (NOT $6 OR COALESCE(event_json::jsonb->>'type','') NOT LIKE 'worktree.%')`,
    [...key, fromSeq, change.throughSeq, change.preserveOperations]);
}

/** Called after the device UPSERT, on the same pinned transaction. A delayed
 * append may commit before a cut (and be erased), or after it (and be refused). */
export async function applyRevision(db: RelayQuery, userId: string, deviceId: string,
  raw: CloudSyncBatchRequest, conversationId: (id: string) => string) {
  const [device] = await db.query<{ history_revision: string | number }>(
    "SELECT history_revision FROM cloud_devices WHERE user_id=$1 AND installation_id=$2 FOR UPDATE",
    [userId, deviceId]);
  const current = Number(device.history_revision);
  const revision = raw.historyRevision ?? 0;
  const conflict = () => new CloudApiError(-32602, 409, "历史版本已变化，请先确认撤回批次");
  if (!Number.isSafeInteger(revision) || revision < current) throw conflict();
  if (raw.historyChanges === undefined) {
    if (revision !== current) throw conflict();
    return current;
  }
  const previous = raw.previousRevision;
  if (previous == null || !Number.isSafeInteger(previous) || previous < 0 || previous > current ||
      !Array.isArray(raw.historyChanges) || !raw.historyChanges.length || raw.historyChanges.length > 50 ||
      raw.tasks || raw.taskEvents || raw.taskRounds || raw.taskFollowUps || raw.taskApprovals ||
      raw.conversations || raw.conversationDeletes || raw.taskDeletes) throw conflict();

  let last = previous;
  let confirmed = previous === current;
  for (const value of raw.historyChanges) {
    const parsed = CloudHistoryChangeSchema.safeParse(value);
    if (!parsed.success || parsed.data.seq <= last) throw new CloudApiError(-32602, 400, "无效历史变更");
    last = parsed.data.seq;
    if (last === current) confirmed = true;
    if (last <= current) continue; // ACK lost. Never reapply a cut over replacement content.
    if (!confirmed) throw conflict();
    await applyChange(db, userId, deviceId, parsed.data, conversationId);
  }
  if (last !== revision) throw conflict();
  await db.query("UPDATE cloud_devices SET history_revision=$3 WHERE user_id=$1 AND installation_id=$2",
    [userId, deviceId, revision]);
  return revision;
}
