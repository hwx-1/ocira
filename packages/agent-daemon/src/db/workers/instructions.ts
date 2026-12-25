import type Database from "better-sqlite3";
import type { TaskModelChoice } from "@myagent/protocol-sdk";

export interface WorkerInstructionRow {
  id: number;
  worker_id: string;
  desktop_owner: string | null;
  prompt: string;
  source: string;
  state: string;
  request_id: string | null;
  return_attempt_id: string | null;
  expert_id: string | null;
  attachment_ids: string;
  model_choice: string | null;
  round: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  overridden_by: string | null;
  overridden_at: number | null;
}

export function createInstructionsRepository(db: Database.Database) {
  function instructionRow(row: WorkerInstructionRow): WorkerInstructionRow {
    return row;
  }

  /** 入队一条指令；requestId 幂等（重复提交返回既有条目，不产生新轮次） */
  function enqueueWorkerInstruction(
    workerId: string,
    input: {
      prompt: string;
      source?: "user" | "coordinator" | "run";
      /** Daemon-side desktop identity, never inferred from the user-facing source label. */
      desktopOwner?: string;
      requestId?: string | null;
      returnAttemptId?: string;
      expertId?: string | null;
      attachmentIds?: string[];
      modelChoice?: TaskModelChoice;
    }
  ): { instruction: WorkerInstructionRow; position: number; duplicated: boolean } {
    if (input.requestId) {
      const existing = workerInstructionForRequest(workerId, input.requestId);
      if (existing) {
        if (input.returnAttemptId && existing.return_attempt_id !== input.returnAttemptId) throw new Error("指令已属于其他轮次，请刷新后核对");
        return { instruction: instructionRow(existing), position: countQueuedWorkerInstructions(workerId), duplicated: true };
      }
    }
    db
      .prepare(
        `INSERT INTO worker_instructions (worker_id, prompt, source, desktop_owner, state, request_id, return_attempt_id, expert_id, attachment_ids, model_choice, round, created_at)
         VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, NULL, ?)`
      )
      .run(
        workerId,
        input.prompt,
        input.source ?? "user",
        input.source === "user" ? input.desktopOwner ?? null : null,
        input.requestId ?? null,
        input.returnAttemptId ?? null,
        input.expertId ?? null,
        JSON.stringify(input.attachmentIds ?? []),
        input.modelChoice ? JSON.stringify(input.modelChoice) : null,
        Date.now()
      );
    const instruction = db
      .prepare("SELECT * FROM worker_instructions WHERE worker_id = ? ORDER BY id DESC LIMIT 1")
      .get(workerId) as WorkerInstructionRow;
    return { instruction: instructionRow(instruction), position: countQueuedWorkerInstructions(workerId), duplicated: false };
  }

  function getWorkerInstruction(id: number): WorkerInstructionRow | undefined {
    return db.prepare("SELECT * FROM worker_instructions WHERE id = ?").get(id) as WorkerInstructionRow | undefined;
  }

  function workerInstructionForReturn(workerId: string, attemptId: string): WorkerInstructionRow | undefined {
    return db.prepare("SELECT * FROM worker_instructions WHERE worker_id = ? AND return_attempt_id = ?")
      .get(workerId, attemptId) as WorkerInstructionRow | undefined;
  }

  function workerInstructionForRequest(workerId: string, requestId: string): WorkerInstructionRow | undefined {
    return db.prepare("SELECT * FROM worker_instructions WHERE worker_id = ? AND request_id = ?")
      .get(workerId, requestId) as WorkerInstructionRow | undefined;
  }

  /** 按幂等键查指令（mailbox.requestShow 用；跨 worker 查最新一条） */
  function findWorkerInstructionByRequestId(requestId: string): WorkerInstructionRow | undefined {
    return db
      .prepare("SELECT * FROM worker_instructions WHERE request_id = ? ORDER BY id DESC LIMIT 1")
      .get(requestId) as WorkerInstructionRow | undefined;
  }

  function listWorkerInstructions(workerId: string, limit = 100): WorkerInstructionRow[] {
    return db
      .prepare("SELECT * FROM worker_instructions WHERE worker_id = ? ORDER BY id DESC LIMIT ?")
      .all(workerId, limit) as WorkerInstructionRow[];
  }

  function getRunningWorkerRound(workerId: string, round: number): WorkerInstructionRow | undefined {
    return db.prepare("SELECT * FROM worker_instructions WHERE worker_id = ? AND round = ? AND state = 'running' ORDER BY id DESC LIMIT 1")
      .get(workerId, round) as WorkerInstructionRow | undefined;
  }

  function countQueuedWorkerInstructions(workerId: string): number {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM worker_instructions WHERE worker_id = ? AND state = 'queued'")
      .get(workerId) as { n: number };
    return row.n;
  }

  /** 最早一条仍在排队的指令（不出队：由调用方标记状态后执行） */
  function nextQueuedWorkerInstruction(workerId: string): WorkerInstructionRow | undefined {
    return db
      .prepare("SELECT * FROM worker_instructions WHERE worker_id = ? AND state = 'queued' ORDER BY id ASC LIMIT 1")
      .get(workerId) as WorkerInstructionRow | undefined;
  }

  function markWorkerInstruction(
    id: number,
    patch: { state?: string; round?: number | null; startedAt?: number | null; finishedAt?: number | null; overriddenBy?: string | null; overriddenAt?: number | null }
  ) {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (patch.state !== undefined) {
      sets.push("state = ?");
      args.push(patch.state);
    }
    if (patch.round !== undefined) {
      sets.push("round = ?");
      args.push(patch.round);
    }
    if (patch.startedAt !== undefined) {
      sets.push("started_at = ?");
      args.push(patch.startedAt);
    }
    if (patch.finishedAt !== undefined) {
      sets.push("finished_at = ?");
      args.push(patch.finishedAt);
    }
    if (patch.overriddenBy !== undefined) {
      sets.push("overridden_by = ?");
      args.push(patch.overriddenBy);
    }
    if (patch.overriddenAt !== undefined) {
      sets.push("overridden_at = ?");
      args.push(patch.overriddenAt);
    }
    if (sets.length === 0) return;
    args.push(id);
    db.prepare(`UPDATE worker_instructions SET ${sets.join(", ")} WHERE id = ?`).run(...args);
  }

  /** 覆盖：把仍在排队的指令全部标记为 overridden，返回被覆盖的条目（原文进审计，不进模型上下文） */
  function overrideQueuedWorkerInstructions(workerId: string, actor: string): WorkerInstructionRow[] {
    const rows = db
      .prepare("SELECT * FROM worker_instructions WHERE worker_id = ? AND state = 'queued' ORDER BY id ASC")
      .all(workerId) as WorkerInstructionRow[];
    if (rows.length === 0) return [];
    const now = Date.now();
    db
      .prepare("UPDATE worker_instructions SET state = 'overridden', overridden_by = ?, overridden_at = ? WHERE worker_id = ? AND state = 'queued'")
      .run(actor, now, workerId);
    return rows.map((r) => ({ ...r, state: "overridden", overridden_by: actor, overridden_at: now }));
  }

  function cancelQueuedWorkerInstructions(workerId: string): number {
    return db
      .prepare("UPDATE worker_instructions SET state = 'cancelled', finished_at = ? WHERE worker_id = ? AND state = 'queued'")
      .run(Date.now(), workerId).changes;
  }

  return {
    enqueueWorkerInstruction, getWorkerInstruction, workerInstructionForReturn,
    workerInstructionForRequest, findWorkerInstructionByRequestId, listWorkerInstructions,
    getRunningWorkerRound, countQueuedWorkerInstructions, nextQueuedWorkerInstruction,
    markWorkerInstruction, overrideQueuedWorkerInstructions, cancelQueuedWorkerInstructions
  };
}
