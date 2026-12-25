import type Database from "better-sqlite3";

export interface WorkerAuditRow {
  id: number;
  worker_id: string;
  action: string;
  actor: string;
  original_instruction_id: number | null;
  original_prompt: string | null;
  new_prompt: string | null;
  reason: string | null;
  created_at: number;
}

export function createWorkerAuditRepository(db: Database.Database) {
  function appendWorkerAudit(row: {
    workerId: string;
    action: string;
    actor?: string;
    originalInstructionId?: number | null;
    originalPrompt?: string | null;
    newPrompt?: string | null;
    reason?: string | null;
  }): WorkerAuditRow {
    const now = Date.now();
    const res = db
      .prepare(
        `INSERT INTO worker_audit (worker_id, action, actor, original_instruction_id, original_prompt, new_prompt, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.workerId,
        row.action,
        row.actor ?? "user",
        row.originalInstructionId ?? null,
        row.originalPrompt ?? null,
        row.newPrompt ?? null,
        row.reason ?? null,
        now
      );
    return {
      id: Number(res.lastInsertRowid),
      worker_id: row.workerId,
      action: row.action,
      actor: row.actor ?? "user",
      original_instruction_id: row.originalInstructionId ?? null,
      original_prompt: row.originalPrompt ?? null,
      new_prompt: row.newPrompt ?? null,
      reason: row.reason ?? null,
      created_at: now
    };
  }

  function listWorkerAudit(workerId: string, limit = 100): WorkerAuditRow[] {
    return db
      .prepare("SELECT * FROM worker_audit WHERE worker_id = ? ORDER BY id DESC LIMIT ?")
      .all(workerId, limit) as WorkerAuditRow[];
  }

  return { appendWorkerAudit, listWorkerAudit };
}
