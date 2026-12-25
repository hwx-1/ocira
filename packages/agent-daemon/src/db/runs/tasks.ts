import type Database from "better-sqlite3";
import type { RunTaskContract } from "@myagent/protocol-sdk";

export interface RunTaskRow {
  contract_json?: string | null;
  baseline_json?: string | null;
  id: string;
  run_id: string;
  spec: string;
  deps: string;
  status: string;
  expert_id: string | null;
  preferred_model_id: string | null;
  worker_id: string | null;
  task_id: string | null;
  retry_of: string | null;
  attempts: number;
  note: string | null;
  result: string | null;
  created_at: number;
  updated_at: number;
}

export function createRunTasksRepository(db: Database.Database) {
  function createRunTask(row: {
    contract?: RunTaskContract;
    baseline?: string;
    id: string;
    runId: string;
    spec: string;
    deps?: string[];
    status?: string;
    expertId?: string | null;
    preferredModelId?: string | null;
    retryOf?: string | null;
    attempts?: number;
    note?: string | null;
  }) {
    const now = Date.now();
    db
      .prepare(
        `INSERT INTO run_tasks (id, run_id, spec, deps, status, expert_id, preferred_model_id, worker_id, task_id, retry_of, attempts, note, result, created_at, updated_at, contract_json, baseline_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, NULL, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.runId,
        row.spec,
        JSON.stringify(row.deps ?? []),
        row.status ?? (row.deps && row.deps.length > 0 ? "pending" : "ready"),
        row.expertId ?? null,
        row.preferredModelId ?? null,
        row.retryOf ?? null,
        row.attempts ?? 0,
        row.note ?? null,
        now,
        now,
        row.contract ? JSON.stringify(row.contract) : null,
        row.baseline ?? null
      );
  }

  function getRunTask(id: string): RunTaskRow | undefined {
    return db.prepare("SELECT * FROM run_tasks WHERE id = ?").get(id) as RunTaskRow | undefined;
  }

  function listRunTasks(runId: string): RunTaskRow[] {
    return db.prepare("SELECT * FROM run_tasks WHERE run_id = ? ORDER BY created_at ASC").all(runId) as RunTaskRow[];
  }

  function updateRunTask(
    id: string,
    patch: {
      status?: string;
      workerId?: string | null;
      taskId?: string | null;
      note?: string | null;
      result?: string | null;
      attempts?: number;
    }
  ) {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      args.push(patch.status);
    }
    if (patch.workerId !== undefined) {
      sets.push("worker_id = ?");
      args.push(patch.workerId);
    }
    if (patch.taskId !== undefined) {
      sets.push("task_id = ?");
      args.push(patch.taskId);
    }
    if (patch.note !== undefined) {
      sets.push("note = ?");
      args.push(patch.note);
    }
    if (patch.result !== undefined) {
      sets.push("result = ?");
      args.push(patch.result);
    }
    if (patch.attempts !== undefined) {
      sets.push("attempts = ?");
      args.push(patch.attempts);
    }
    if (sets.length === 0) return;
    args.push(Date.now(), id);
    db.prepare(`UPDATE run_tasks SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).run(...args);
  }

  /** 重试链根（沿 retry_of 回溯） */
  function runTaskChainRoot(id: string): string {
    let current = getRunTask(id);
    const guard = new Set<string>();
    while (current?.retry_of && !guard.has(current.id)) {
      guard.add(current.id);
      const parent = getRunTask(current.retry_of);
      if (!parent) break;
      current = parent;
    }
    return current?.id ?? id;
  }

  /** 该重试链上已失败的次数（同一链连续 3 次失败即熔断） */
  function countRunTaskChainFailures(id: string): number {
    const root = runTaskChainRoot(id);
    const row = db
      .prepare(
        `WITH RECURSIVE chain(id) AS (
           SELECT ?
           UNION ALL
           SELECT t.id FROM run_tasks t JOIN chain c ON t.retry_of = c.id
         )
         SELECT COUNT(*) AS n FROM run_tasks WHERE id IN (SELECT id FROM chain) AND status = 'failed'`
      )
      .get(root) as { n: number };
    return row.n;
  }

  return {
    createRunTask, getRunTask, listRunTasks, updateRunTask, runTaskChainRoot, countRunTaskChainFailures
  };
}
