import { createHash, randomUUID } from "node:crypto";
import { daemonDb as db } from "../db/sqlite.js";
import { runEvidence } from "./bot-review.js";
import { readCheckpoint } from "./task-checkpoint.js";
import { engineSettings } from "./settings.js";
import { cloudSession } from "./cloud-session.js";
import { remoteManager } from "./remote.js";
import { pushManager, type PushSubmission } from "./push.js";

type Kind = "approval" | "input" | "review" | "failure" | "interrupted";
type Entry = {
  id: number; task_id: string; attempt_id: string; run_id: string; source_seq: number;
  kind: Kind; approval_id: string | null; owner: string; channel: string;
  state: string; tries: number; created_at: number; updated_at: number;
};
const EXPIRES = 15 * 60_000;
const RETRY = [30_000, 120_000];

function currentOwner() {
  const session = cloudSession.status();
  if (session.linked && (!session.cloudUrl || !session.userId)) return null;
  return session.linked ? createHash("sha256").update(JSON.stringify([session.cloudUrl, session.userId])).digest("hex") : "desktop";
}

function enabled(kind: Kind) {
  const preferences = engineSettings.get().notifications;
  if (!preferences || engineSettings.getLastError()) return false;
  return kind === "approval" || kind === "input" ? preferences.onApprovalNeeded : preferences.onTaskComplete;
}

/** Must be called in the same transaction as the task event and Bot projections.
 * One actionable event, one row per already eligible channel. Never persist body or summary. */
export function recordBotReminder(runId: string | undefined, taskId: string, seq: number, approvalId?: string) {
  if (!runId) return;
  const task = db.getTask(taskId);
  const run = db.getBotRun(runId);
  const point = readCheckpoint(taskId);
  if (!run || !task || run.task_id !== taskId || run.bot_id !== task.botId || !point ||
      point.ownerBotId !== run.bot_id || task.archivedAt) return;
  const kind = run.status === "waiting_approval" && approvalId ? "approval"
    : run.status === "waiting_input" ? "input"
    : run.status === "completed" && runEvidence(run).review?.state === "pending" ? "review"
    : run.status === "failed" ? "failure" : run.status === "interrupted" ? "interrupted" : undefined;
  if (!kind) return;
  const owner = currentOwner();
  const now = Date.now();
  const allowed = owner !== null && enabled(kind) && !!db.getBot(run.bot_id)?.enabled &&
    !!db.getBotAutomation(run.automation_id)?.enabled;
  const channels = ["desktop"];
  if (allowed) channels.push(...remoteManager.botPushTargets(task, kind === "approval").keys());
  const insert = db.db.prepare(`INSERT INTO bot_reminders
    (run_id, task_id, attempt_id, source_seq, kind, approval_id, owner, channel, state, next_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id, attempt_id, kind, source_seq, channel) DO NOTHING`);
  for (const channel of channels) insert.run(runId, taskId, point.attemptId, seq, kind, approvalId ?? null,
    owner ?? "unverified", channel, allowed ? "pending" : "cancelled", now, now, now);
}

/** Reread attempt + task + pending intent. No reminder is authorization for a follow-up. */
function validate(row: Entry, now: number) {
  if (row.created_at > now || now - row.created_at >= EXPIRES || !enabled(row.kind) || row.owner !== currentOwner()) return;
  const task = db.getTask(row.task_id);
  const run = db.getBotRun(row.run_id);
  if (!task || task.archivedAt || !run || run.task_id !== task.id || run.bot_id !== task.botId ||
      !db.getBot(run.bot_id)?.enabled || !db.getBotAutomation(run.automation_id)?.enabled ||
      db.db.prepare("SELECT 1 FROM github_check_sources WHERE run_id=? AND superseded=1").get(run.id)) return;
  const point = readCheckpoint(task.id);
  if (point?.attemptId !== row.attempt_id || point.ownerBotId !== run.bot_id) return;
  if (row.kind === "approval") {
    if (run.status !== "waiting_approval" || point.status !== "running" ||
        !db.db.prepare("SELECT 1 FROM approvals WHERE id=? AND task_id=? AND attempt_id=? AND status='pending'")
          .get(row.approval_id, task.id, row.attempt_id)) return;
  } else {
    const status = { input: "waiting_input", review: "completed", failure: "failed", interrupted: "interrupted" }[row.kind];
    if (run.status !== status || task.status !== status || point.status !== status ||
      (row.kind === "review" && runEvidence(run).review?.state !== "pending")) return;
  }
  return row.channel === "desktop" ? "desktop" : remoteManager.botPushTargets(task, row.kind === "approval").get(row.channel);
}

function claim(row: Entry, now: number) {
  const destination = validate(row, now);
  if (!destination) {
    db.db.prepare("UPDATE bot_reminders SET state='cancelled', updated_at=? WHERE id=? AND state='pending'").run(now, row.id);
    return;
  }
  const token = randomUUID();
  const changed = db.db.prepare(`UPDATE bot_reminders SET state=?, claim=?, tries=tries+1, updated_at=?
    WHERE id=? AND state='pending' AND next_at<=?`).run(row.channel === "desktop" ? "reserved" : "sending", token, now, row.id, now);
  if (changed.changes) return { token, destination, kind: row.kind };
}

/** Persist the reservation before passing control to an OS or network API.
 * If we crash or lose the ACK, another client may not steal or resend it. */
export function recoverBotReminders(now = Date.now(), startup = false) {
  db.db.prepare(`UPDATE bot_reminders SET state='unknown', claim=NULL, updated_at=?
    WHERE state IN ('reserved','sending') AND (?=1 OR updated_at<=?)`).run(now, startup ? 1 : 0, now - 60_000);
  db.db.prepare("UPDATE bot_reminders SET state='cancelled',updated_at=? WHERE state='pending' AND created_at<=?")
    .run(now, now - EXPIRES);
}

export function cancelDisabledReminders(approval: boolean, completed: boolean, remote: boolean, remoteApproval: boolean) {
  db.db.prepare(`UPDATE bot_reminders SET state='cancelled',claim=NULL,updated_at=? WHERE state IN ('pending','reserved')
    AND ((?=0 AND kind IN ('input','approval')) OR (?=0 AND kind NOT IN ('input','approval')) OR (?=0 AND channel!='desktop')
      OR (?=0 AND channel!='desktop' AND kind='approval'))`)
    .run(Date.now(), Number(approval), Number(completed), Number(remote), Number(remoteApproval));
}

export function claimDesktopReminder(now = Date.now()) {
  return db.db.transaction(() => {
    const rows = db.db.prepare(`SELECT * FROM bot_reminders WHERE channel='desktop' AND state='pending' AND next_at<=?
      ORDER BY next_at,id LIMIT 32`).all(now) as Entry[];
    for (const row of rows) {
      const item = claim(row, now);
      if (item) return { token: item.token, kind: item.kind };
    }
    const next = db.db.prepare("SELECT MIN(next_at) AS due FROM bot_reminders WHERE channel='desktop' AND state='pending'")
      .get() as { due: number | null };
    return { retryAfterMs: next.due === null ? null : Math.max(0, next.due - now) };
  })();
}

export function confirmDesktopReminder(token: string, focused: boolean, now = Date.now()) {
  const row = db.db.prepare("SELECT * FROM bot_reminders WHERE channel='desktop' AND state='reserved' AND claim=?")
    .get(token) as Entry | undefined;
  if (!row) return false;
  if (now - row.updated_at >= 60_000 || (focused && engineSettings.get().notifications.onlyWhenUnfocused) ||
      !validate(row, now)) {
    finishBotReminder(token, "cancelled");
    return false;
  }
  return db.db.prepare("UPDATE bot_reminders SET state='sending',updated_at=? WHERE claim=? AND state='reserved'")
    .run(now, token).changes === 1;
}

export function finishBotReminder(token: string, result: PushSubmission, now = Date.now()) {
  return db.db.transaction(() => {
    const row = db.db.prepare("SELECT * FROM bot_reminders WHERE state IN ('reserved','sending') AND claim=?").get(token) as Entry | undefined;
    if (!row) return false;
    if (row.state === "reserved" && result === "submitted") return false;
    // Once the OS was called, even a thrown error can mean it accepted the notification.
    if (row.channel === "desktop" && row.state === "sending" && result === "transient") result = "unknown";
    const delay = RETRY[row.tries - 1];
    const state = result !== "transient" ? result
      : !validate(row, now) ? "cancelled" : delay === undefined ? "exhausted" : "pending";
    return db.db.prepare(`UPDATE bot_reminders SET state=?, next_at=?, updated_at=?, claim=NULL
      WHERE id=? AND state IN ('reserved','sending') AND claim=?`).run(state, now + (delay ?? 0), now, row.id, token).changes === 1;
  })();
}

/** Minimal navigation data only, never a model-generated command, prompt or path. */
export async function dispatchBotPushes(now = Date.now()) {
  const rows = db.db.prepare(`SELECT * FROM bot_reminders WHERE channel!='desktop' AND state='pending' AND next_at<=?
    ORDER BY next_at,id LIMIT 16`).all(now) as Entry[];
  for (const row of rows) {
    const next = db.db.transaction(() => claim(row, Date.now()))();
    if (!next) continue;
    const approval = row.kind === "approval";
    const title = { input: "等待你的回答", approval: "需要审批", review: "Bot 结果待验收",
      failure: "Bot 任务失败", interrupted: "Bot 任务中断" }[row.kind];
    const outcome = await pushManager.submit(next.destination, {
      title, body: "请打开 Ocira 查看任务", data: { taskId: row.task_id,
        type: approval ? "approval.required" : "task.finished", ...(approval && { approvalId: row.approval_id }) }
    });
    finishBotReminder(next.token, outcome);
  }
}

export function reminderIssue(runId: string, attemptId?: string) {
  if (!attemptId) return;
  const row = db.db.prepare(`SELECT state FROM bot_reminders WHERE run_id=? AND attempt_id=?
    AND source_seq=(SELECT MAX(source_seq) FROM bot_reminders WHERE run_id=? AND attempt_id=?)
    AND state IN ('unknown','exhausted') ORDER BY state DESC LIMIT 1`).get(runId, attemptId, runId, attemptId) as
    { state: "unknown" | "exhausted" } | undefined;
  return row?.state;
}

export function canNotifyLive(taskId: string, seq: number) {
  try {
    const row = db.db.prepare(`SELECT * FROM bot_reminders WHERE source_seq=? AND task_id=?
      AND channel='desktop' AND state='pending' LIMIT 1`).get(seq, taskId) as Entry | undefined;
    if (!row || !validate(row, Date.now())) return false;
    const scope = engineSettings.get().remote;
    return scope.enabled && (row.kind !== "approval" || scope.allowApprovals) &&
      remoteManager.botEventAllowed(db.getTask(taskId)!);
  } catch { return false; }
}

let sweeping = false;
export function sweepBotReminders() {
  if (sweeping) return;
  sweeping = true;
  void (async () => {
    recoverBotReminders();
    await dispatchBotPushes();
  })().catch(() => console.warn("[Bots] 站内待办已保存，提醒投递暂不可用"))
    .finally(() => { sweeping = false; });
}
