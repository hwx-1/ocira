import { listVisible } from "./visible-rows.js";
import type Database from "better-sqlite3";

const JOB_SELECT =
  "SELECT id, task_id as taskId, workspace_path as workspacePath, command, pid, status, exit_code as exitCode, log_path as logPath, created_at as createdAt, updated_at as updatedAt FROM jobs";

export interface JobRow {
  id: string;
  taskId: string;
  workspacePath: string;
  command: string;
  pid: number | null;
  status: string;
  exitCode: number | null;
  logPath: string;
  createdAt: number;
  updatedAt: number;
}

export function createJobsRepository(db: Database.Database) {
  function createJob(record: { id: string; taskId: string; workspacePath: string; command: string; pid: number | null; logPath: string }) {
    const now = Date.now();
    db
      .prepare("INSERT INTO jobs (id, task_id, workspace_path, command, pid, status, log_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?)")
      .run(record.id, record.taskId, record.workspacePath, record.command, record.pid, record.logPath, now, now);
  }

  function attachJobPid(id: string, pid: number) {
    const result = db.prepare("UPDATE jobs SET pid = ?, updated_at = ? WHERE id = ? AND pid IS NULL AND status = 'running'")
      .run(pid, Date.now(), id);
    if (result.changes !== 1) throw new Error("无法登记后台作业进程");
  }

  function updateJob(id: string, status: string, exitCode: number | null) {
    db.prepare("UPDATE jobs SET status = ?, exit_code = ?, updated_at = ? WHERE id = ?").run(status, exitCode, Date.now(), id);
  }

  function getJob(id: string): JobRow | undefined {
    return db.prepare(`${JOB_SELECT} WHERE id = ?`).get(id) as JobRow | undefined;
  }

  function listJobs(taskId?: string, limit = 50, visible?: (row: JobRow) => boolean): JobRow[] {
    const sql = `${JOB_SELECT} ${taskId ? "WHERE task_id = ?" : ""} ORDER BY created_at DESC`;
    return listVisible(db, sql, taskId ? [taskId] : [], limit, visible);
  }

  function listRunningJobs(): JobRow[] {
    return db.prepare(`${JOB_SELECT} WHERE status IN ('running', 'terminating')`).all() as JobRow[];
  }

  return { createJob, attachJobPid, updateJob, getJob, listJobs, listRunningJobs };
}
