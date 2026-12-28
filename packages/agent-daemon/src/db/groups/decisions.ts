import type Database from "better-sqlite3";

interface DecisionGateRaw {
  id: string;
  group_id: string;
  task_id: string | null;
  board_task_id: string | null;
  bot_id: string | null;
  question: string;
  options: string;
  status: "pending" | "resolved" | "rejected" | "cancelled";
  selected_option: string | null;
  note: string | null;
  resolved_by: string | null;
  created_at: number;
  resolved_at: number | null;
}

export interface DecisionGateRow {
  id: string;
  groupId: string;
  taskId: string | null;
  boardTaskId: string | null;
  botId: string | null;
  question: string;
  options: Array<{ key: string; label: string; description?: string }>;
  status: "pending" | "resolved" | "rejected" | "cancelled";
  selectedOption: string | null;
  note: string | null;
  resolvedBy: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

function parseDecisionGate(raw: DecisionGateRaw): DecisionGateRow {
  let options: Array<{ key: string; label: string; description?: string }> = [];
  try {
    const parsed = JSON.parse(raw.options);
    if (Array.isArray(parsed)) options = parsed;
  } catch { /* ignore */ }
  return {
    id: raw.id,
    groupId: raw.group_id,
    taskId: raw.task_id,
    boardTaskId: raw.board_task_id,
    botId: raw.bot_id,
    question: raw.question,
    options,
    status: raw.status,
    selectedOption: raw.selected_option,
    note: raw.note,
    resolvedBy: raw.resolved_by,
    createdAt: raw.created_at,
    resolvedAt: raw.resolved_at
  };
}

export function createDecisionsRepository(db: Database.Database) {
  function createDecisionGate(input: {
    id: string;
    groupId: string;
    taskId?: string | null;
    sourceAttemptId?: string;
    boardTaskId?: string | null;
    botId?: string | null;
    question: string;
    options: Array<{ key: string; label: string; description?: string }>;
  }): DecisionGateRow {
    const now = Date.now();
    db
      .prepare(
        `INSERT INTO decision_gates (id, group_id, task_id, source_attempt_id, board_task_id, bot_id, question, options, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(
        input.id,
        input.groupId,
        input.taskId ?? null,
        input.sourceAttemptId ?? null,
        input.boardTaskId ?? null,
        input.botId ?? null,
        input.question,
        JSON.stringify(input.options),
        now
      );
    return getDecisionGate(input.id)!;
  }

  function getDecisionGate(id: string): DecisionGateRow | undefined {
    const raw = db.prepare("SELECT * FROM decision_gates WHERE id = ?").get(id) as DecisionGateRaw | undefined;
    return raw ? parseDecisionGate(raw) : undefined;
  }

  function listDecisionGates(groupId: string, limit = 100): DecisionGateRow[] {
    const rows = db
      .prepare("SELECT * FROM decision_gates WHERE group_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(groupId, limit) as DecisionGateRaw[];
    return rows.map(parseDecisionGate);
  }

  function resolveDecisionGate(input: {
    id: string;
    status: "resolved" | "rejected" | "cancelled";
    selectedOption?: string | null;
    note?: string | null;
    resolvedBy?: string;
  }): DecisionGateRow | undefined {
    const now = Date.now();
    const changed = db
      .prepare(
        `UPDATE decision_gates
         SET status = ?, selected_option = ?, note = ?, resolved_by = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(
        input.status,
        input.selectedOption ?? null,
        input.note ?? null,
        input.resolvedBy ?? "user",
        now,
        input.id
      ).changes;
    if (changed !== 1) return undefined;
    return getDecisionGate(input.id);
  }

  function groupContinuationAttempt(taskId: string, gateId?: string) {
    const row = db.prepare(`SELECT c.attempt_id AS id FROM tasks t
      JOIN task_checkpoints c ON c.task_id=t.id AND c.round=t.round
      WHERE t.id=? AND (? IS NULL OR EXISTS (SELECT 1 FROM decision_gates g WHERE g.id=?
        AND g.task_id=t.id AND g.group_id=t.group_id AND g.bot_id=t.bot_id AND g.source_attempt_id=c.attempt_id
        AND g.status IN ('resolved','rejected')))`)
      .get(taskId, gateId ?? null, gateId ?? null) as { id: string } | undefined;
    return row?.id;
  }

  return { createDecisionGate, getDecisionGate, listDecisionGates, resolveDecisionGate, groupContinuationAttempt };
}
