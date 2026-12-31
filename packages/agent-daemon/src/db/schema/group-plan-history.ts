import type Database from "better-sqlite3";
import { readReviewRecord, type ReviewedStep } from "../../group-plan/review.js";
import type { PauseReason } from "../../group-plan/state.js";

/** Preserve the delivery contract of completed, pinned attempts only. A new
 * attempt in an older plan always gets the current file policy. */
export function migrateGroupDeliveryVersion(db: Database.Database) {
  const fields = db.pragma("table_info(task_attempts)") as { name: string }[];
  if (!fields.some(field => field.name === "group_delivery_version")) {
    db.exec(`ALTER TABLE task_attempts ADD COLUMN group_delivery_version INTEGER NOT NULL DEFAULT 2;
    UPDATE task_attempts SET group_delivery_version=1
    WHERE status='completed' AND id IN (
      SELECT b.delivery_attempt_id FROM group_board_tasks b
      JOIN task_attempts a ON a.id=b.delivery_attempt_id AND a.task_id=b.task_id
      WHERE b.plan_source IS NOT NULL AND b.status='completed' AND b.delivery_attempt_id IS NOT NULL
    );`);
  }
  if (!fields.some(field => field.name === "legacy_group_base")) {
    // Before baseTree was recorded, a completed attempt used the task baseline.
    // Pin it once, only for the original completed delivery. Never infer it for retries.
    db.exec(`ALTER TABLE task_attempts ADD COLUMN legacy_group_base TEXT;
      UPDATE task_attempts AS a SET legacy_group_base=t.base_ref
      FROM tasks AS t JOIN group_board_tasks AS b ON b.task_id=t.id
      WHERE a.id=b.delivery_attempt_id AND a.task_id=t.id AND a.status='completed'
        AND b.status='completed' AND b.plan_source IS NOT NULL AND t.isolation='worktree'
        AND CASE WHEN json_valid(a.receipt_json) THEN
          json_extract(a.receipt_json,'$.delivery')='task_branch'
          AND json_type(a.receipt_json,'$.baseTree') IS NULL
          AND json_type(a.receipt_json,'$.baseRef') IS NULL
          AND json_type(a.receipt_json,'$.revision.tree')='text' END;`);
  }
}

/** One-time import for old installations. Only the latest plan in each thread can be resumed.
 * A blocked result must be linked to that plan's own review and its original coordinator. */
export function backfillGroupPlanHistory(db: Database.Database) {
  const latest = db.prepare(`SELECT source_id,group_id,thread_id,coordinator_id,state,review_count FROM group_plans
    WHERE source_id IN (SELECT MAX(source_id) FROM group_plans GROUP BY group_id,thread_id)`).all() as {
    source_id: number; group_id: string; thread_id: string; coordinator_id: string; state: string; review_count: number;
  }[];
  if (!latest.length) return;
  const transitions = db.prepare(`SELECT id,json_extract(meta,'$.planState') AS state,json_extract(meta,'$.reviewBlocked') AS blocked
    FROM group_messages WHERE group_id=? AND thread_id=? AND id>? AND sender='system' AND kind='text'
    AND json_valid(meta) AND json_extract(meta,'$.sourceMessageId')=? AND json_extract(meta,'$.planState') IS NOT NULL
    ORDER BY id DESC LIMIT 2`);
  const reply = db.prepare(`SELECT id,content FROM group_messages WHERE group_id=? AND thread_id=? AND id>? AND id<?
    AND sender='bot' AND bot_id=? AND kind='text' AND json_valid(meta) AND json_extract(meta,'$.replyToId')=?
    AND coalesce(json_extract(meta,'$.incomplete'),0)=0 AND coalesce(json_extract(meta,'$.editState'),'') <> 'superseded'
    ORDER BY id DESC LIMIT 1`);
  const steps = db.prepare(`SELECT id,status,assignee_bot_id AS assigneeBotId,plan_kind AS planKind
    FROM group_board_tasks WHERE group_id=? AND plan_source=? ORDER BY created_at,rowid`);
  const save = db.prepare("UPDATE group_plans SET last_message_id=?, pause_reason=?, review_json=? WHERE source_id=?");
  for (const plan of latest) {
    const { group_id, thread_id, source_id, coordinator_id } = plan;
    const [last, prior] = transitions.all(group_id, thread_id, source_id, source_id) as
      { id: number; state: string; blocked?: number }[];
    let reason: PauseReason | null = null;
    let review;
    if (plan.state === "paused") {
      const rows = steps.all(group_id, String(source_id)) as (ReviewedStep & { status: string })[];
      const allDelivered = rows.length > 0 && rows.every(row => row.status === "completed");
      reason = rows.some(row => row.status === "failed") ? "execution_failed" : "manual";
      if (allDelivered && last?.state === "paused" && prior?.state === "reviewing") {
        const response = reply.get(group_id, thread_id, prior.id, last.id, coordinator_id, prior.id) as
          { id: number; content: string } | undefined;
        if (response) review = readReviewRecord(response.content, plan.review_count, response.id, rows);
        if (review?.verdict === "BLOCKED") reason = "blocked";
        else if (last.blocked) reason = "invalid_delivery";
      }
    }
    save.run(last?.id ?? source_id, reason, review ? JSON.stringify(review) : null, source_id);
  }
}
