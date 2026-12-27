import type { DelegatedTaskDetail, DelegatedTaskEvent, DelegatedTaskReadParams } from "@myagent/protocol-sdk";
import type { DaemonDatabase, TaskRow } from "../db/sqlite.js";

type EventRow = {
  seq: number;
  createdAt: number;
  kind: string;
  attemptId: unknown;
  round: unknown;
  title: unknown;
  agentId: unknown;
  agentName: unknown;
  phase: unknown;
  summary: unknown;
  percent: unknown;
  output: unknown;
  status: unknown;
  requestId: unknown;
};

const LIMIT = 30;
// Every JSON expression is independently safe: SQLite may reorder WHERE predicates.
const json = (field: string) => `CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.${field}') END`;
const visible = `recalled_at IS NULL AND task_id = ? AND ${json("boardTaskId")} = ?
  AND CASE WHEN json_valid(event_json) THEN
    (json_extract(event_json, '$.type') GLOB 'ephemeral.task_*' OR json_extract(event_json, '$.type') = 'ephemeral.progress') ELSE 0 END
  AND ${json("type")} IN
    ('ephemeral.task_published', 'ephemeral.task_claimed', 'ephemeral.task_started', 'ephemeral.progress', 'ephemeral.task_stop_requested', 'ephemeral.task_finished',
     'ephemeral.task_steer_queued', 'ephemeral.task_steer_delivered', 'ephemeral.task_steer_dropped')`;
const fields = `seq, created_at AS createdAt,
  ${json("type")} AS kind, ${json("attemptId")} AS attemptId,
  ${json("round")} AS round, substr(${json("title")}, 1, 240) AS title,
  substr(${json("agentId")}, 1, 160) AS agentId, substr(${json("agentName")}, 1, 240) AS agentName,
  substr(${json("phase")}, 1, 160) AS phase, substr(${json("summary")}, 1, 1200) AS summary,
  ${json("percent")} AS percent, substr(${json("outputSummary")}, 1, 1200) AS output,
  ${json("status")} AS status, substr(${json("requestId")}, 1, 36) AS requestId`;

function text(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return;
  // The UI renders plain text. Strip terminal controls and invisible directional overrides as well.
  return (value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, "").trim().slice(0, limit) || undefined);
}

function terminal(status: unknown): DelegatedTaskEvent["status"] {
  if (status === "completed" || status === "failed" || status === "cancelled") return status;
}

function eventView(row: EventRow): DelegatedTaskEvent {
  const base = { seq: row.seq, createdAt: row.createdAt };
  switch (row.kind) {
    case "ephemeral.task_published":
      return { ...base, kind: "published", text: text(row.title, 120) };
    case "ephemeral.task_claimed":
      return { ...base, kind: "claimed", text: text(row.agentName, 120) };
    case "ephemeral.task_started":
      return { ...base, kind: "started", text: text(row.agentName, 120) };
    case "ephemeral.task_steer_queued":
    case "ephemeral.task_steer_delivered":
    case "ephemeral.task_steer_dropped": {
      const kind = row.kind === "ephemeral.task_steer_queued" ? "steer_queued"
        : row.kind === "ephemeral.task_steer_delivered" ? "steer_delivered" : "steer_dropped";
      return { ...base, kind, requestId: text(row.requestId, 36) };
    }
    case "ephemeral.task_stop_requested":
      return { ...base, kind: "stop_requested" };
    case "ephemeral.progress":
      return { ...base, kind: "progress", phase: text(row.phase, 80), text: text(row.summary, 600),
        percent: typeof row.percent === "number" && row.percent >= 0 && row.percent <= 100 ? row.percent : undefined };
    default: {
      const status = terminal(row.status);
      return { ...base, kind: "finished", text: status === "completed" ? text(row.output, 600) : undefined, status };
    }
  }
}

/** Rejoin saved per-child milestones. Does not replay private tool arguments, prompts or reasoning. */
export function readDelegatedTask(
  db: DaemonDatabase, task: Pick<TaskRow, "id" | "status" | "round">, input: DelegatedTaskReadParams
): DelegatedTaskDetail | null {
  if (task.id !== input.taskId) return null;
  const key = [task.id, input.boardTaskId] as const;
  const latest = db.db.prepare(`SELECT ${fields} FROM task_events WHERE ${visible} ORDER BY seq DESC LIMIT 1`).get(...key) as EventRow | undefined;
  if (!latest) return null;
  const attemptId = text(latest.attemptId, 160) ?? null;
  const sameAttempt = `${visible} AND ${json("attemptId")} IS ?`;
  const attemptKey = [...key, attemptId] as const;
  const origin = db.db.prepare(`SELECT ${fields} FROM task_events WHERE ${sameAttempt}
    AND ${json("type")} = 'ephemeral.task_published' ORDER BY seq DESC LIMIT 1`).get(...attemptKey) as EventRow | undefined;
  const latestState = db.db.prepare(`SELECT ${fields} FROM task_events WHERE ${sameAttempt}
    AND ${json("type")} IN ('ephemeral.task_published', 'ephemeral.task_claimed', 'ephemeral.task_started',
      'ephemeral.task_stop_requested', 'ephemeral.task_finished') ORDER BY seq DESC LIMIT 1`).get(...attemptKey) as EventRow | undefined;
  const earliest = origin?.seq ?? 0;
  const pageLimit = input.limit ?? LIMIT;
  const rows = db.db.prepare(`SELECT ${fields} FROM task_events WHERE ${sameAttempt}
    AND seq >= ? AND seq < ? ORDER BY seq DESC LIMIT ?`)
    .all(...attemptKey, earliest, input.beforeSeq ?? Number.MAX_SAFE_INTEGER, pageLimit + 1) as EventRow[];

  const attempt = attemptId ? db.db.prepare(`SELECT round, status FROM task_attempts WHERE task_id = ? AND id = ?`)
    .get(task.id, attemptId) as { round: number; status: string } | undefined : undefined;
  const round = attempt?.round ?? (typeof latest.round === "number" && Number.isSafeInteger(latest.round) && latest.round > 0 ? latest.round : null);
  const watermark = db.db.prepare("SELECT pruned_to AS seq FROM task_event_watermarks WHERE task_id = ?")
    .get(task.id) as { seq: number } | undefined;
  const stage = latestState && eventView(latestState);
  let status: DelegatedTaskDetail["status"] = stage?.status ?? "unknown";
  if (stage && stage.kind !== "finished") {
    const live = task.status === "running" && (attemptId ? attempt?.status === "running" : latest.round === task.round);
    if (live) status = stage.kind === "published" ? "open" : stage.kind === "claimed" ? "claimed" : stage.kind === "stop_requested" ? "stopping" : "running";
    // Parent restart recovery records the actual attempt interruption, not a child completion.
    else if (attempt?.status === "interrupted") status = "interrupted";
  }
  const page = rows.slice(0, pageLimit).reverse();
  const agent = latestState?.agentId ? latestState
    : db.db.prepare(`SELECT ${fields} FROM task_events WHERE ${sameAttempt}
        AND seq >= ? AND ${json("type")} IN ('ephemeral.task_claimed', 'ephemeral.task_started')
        AND ${json("agentId")} IS NOT NULL ORDER BY seq DESC LIMIT 1`)
      .get(...attemptKey, earliest) as EventRow | undefined;
  return {
    taskId: task.id, boardTaskId: input.boardTaskId, attemptId, round,
    title: text(origin?.title, 120) ?? null, status, agentId: text(agent?.agentId, 160) ?? null,
    agentName: text(agent?.agentName, 120) ?? null, events: page.map(eventView),
    nextBeforeSeq: rows.length > pageLimit ? page[0].seq : null,
    historyIncomplete: !origin || (watermark?.seq ?? 0) >= origin.seq
  };
}
