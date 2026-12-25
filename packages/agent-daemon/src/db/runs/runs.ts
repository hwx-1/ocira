import type Database from "better-sqlite3";
import type { RunTaskRow } from "./tasks.js";

export interface RunRow {
  id: string;
  objective: string;
  project_path: string | null;
  status: string;
  created_at: number;
  updated_at: number;
}

export function createRunsRepository(db: Database.Database) {
  function createRun(row: { id: string; objective: string; projectPath?: string | null }) {
    const now = Date.now();
    db
      .prepare("INSERT INTO runs (id, objective, project_path, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)")
      .run(row.id, row.objective, row.projectPath ?? null, now, now);
  }

  function getRun(id: string): RunRow | undefined {
    return db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
  }

  function listRuns(limit = 50): RunRow[] {
    return db.prepare("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?").all(limit) as RunRow[];
  }

  function listActiveRunIds(): string[] {
    return (db.prepare("SELECT id FROM runs WHERE status = 'active' ORDER BY created_at ASC").all() as { id: string }[])
      .map((row) => row.id);
  }

  function settleInterruptedRunTasks(): number {
    return db.prepare(`UPDATE run_tasks
       SET status = 'failed', note = '引擎重启后未能确认上一次执行结果。未自动重跑；请先检查工作树与执行记录。', updated_at = ?
       WHERE status = 'dispatched' AND EXISTS (
         SELECT 1 FROM runs WHERE runs.id = run_tasks.run_id AND runs.status = 'active'
       ) AND (task_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM tasks WHERE tasks.id = run_tasks.task_id AND tasks.status IN ('queued', 'running', 'waiting_input')
       )) AND NOT EXISTS (
         SELECT 1 FROM tasks WHERE tasks.id = run_tasks.task_id AND tasks.status = 'completed'
       )`).run(Date.now()).changes;
  }

  function listUnsettledCompletedRunTasks(): RunTaskRow[] {
    return db.prepare(`SELECT run_tasks.* FROM run_tasks
      JOIN tasks ON tasks.id = run_tasks.task_id JOIN runs ON runs.id = run_tasks.run_id
      WHERE run_tasks.status = 'dispatched' AND tasks.status = 'completed' AND runs.status = 'active'`).all() as RunTaskRow[];
  }

  function setRunStatus(id: string, status: string) {
    db.prepare("UPDATE runs SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
  }

  return {
    createRun, getRun, listRuns, listActiveRunIds, settleInterruptedRunTasks,
    listUnsettledCompletedRunTasks, setRunStatus
  };
}
