import type Database from "better-sqlite3";

export interface WorkerRow {
  id: string;
  agent_kind: string;
  agent: string | null;
  bot_id: string | null;
  group_id: string | null;
  project_path: string;
  task_id: string | null;
  run_id: string | null;
  run_task_id: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  base_ref: string | null;
  keep_open: number;
  paused: number;
  terminal_id: string | null;
  released_at: number | null;
  created_at: number;
  updated_at: number;
}

export function createWorkersRepository(db: Database.Database) {
  function createWorker(row: {
    id: string;
    agentKind: "builtin" | "cli";
    agent?: string | null;
    botId?: string | null;
    groupId?: string | null;
    projectPath: string;
    taskId?: string | null;
    runId?: string | null;
    runTaskId?: string | null;
    worktreePath?: string | null;
    branchName?: string | null;
    baseRef?: string | null;
  }) {
    const now = Date.now();
    db
      .prepare(
        `INSERT INTO workers (id, agent_kind, agent, bot_id, group_id, project_path, task_id, run_id, run_task_id, worktree_path, branch_name, base_ref, keep_open, paused, terminal_id, released_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, NULL, ?, ?)`
      )
      .run(
        row.id,
        row.agentKind,
        row.agent ?? null,
        row.botId ?? null,
        row.groupId ?? null,
        row.projectPath,
        row.taskId ?? null,
        row.runId ?? null,
        row.runTaskId ?? null,
        row.worktreePath ?? null,
        row.branchName ?? null,
        row.baseRef ?? null,
        now,
        now
      );
  }

  function getWorker(id: string): WorkerRow | undefined {
    return db.prepare("SELECT * FROM workers WHERE id = ?").get(id) as WorkerRow | undefined;
  }

  function listWorkers(filter: { groupId?: string; includeReleased?: boolean; limit?: number } = {}): WorkerRow[] {
    const conds: string[] = [];
    const args: unknown[] = [];
    if (filter.groupId) {
      conds.push("group_id = ?");
      args.push(filter.groupId);
    }
    if (!filter.includeReleased) conds.push("released_at IS NULL");
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    args.push(filter.limit ?? 200);
    return db.prepare(`SELECT * FROM workers ${where} ORDER BY created_at DESC LIMIT ?`).all(...args) as WorkerRow[];
  }

  /** Scheduling is based on every live assignment, independent of pagination in the worker list. */
  function listActiveGroupWorkers(groupId: string) {
    return db.prepare(`SELECT w.id, w.bot_id AS botId, w.agent_kind AS agentKind, t.id AS taskId,
        t.group_thread_id AS threadId, t.status, t.expert_id AS expertId
      FROM workers w JOIN tasks t ON t.id = w.task_id
      WHERE w.group_id = ? AND w.bot_id IS NOT NULL AND w.released_at IS NULL
        AND t.archived_at IS NULL AND t.status IN ('queued', 'running', 'waiting_input')
      ORDER BY w.created_at DESC`).all(groupId) as Array<{
        id: string; botId: string; agentKind: string; taskId: string; threadId: string | null;
        status: "queued" | "running" | "waiting_input"; expertId: string | null;
      }>;
  }

  function setWorkerTask(id: string, taskId: string) {
    db.prepare("UPDATE workers SET task_id = ?, updated_at = ? WHERE id = ?").run(taskId, Date.now(), id);
  }

  function attachWorkerWorktree(id: string, info: { worktreePath: string; branch: string; baseRef: string }) {
    db
      .prepare("UPDATE workers SET worktree_path = ?, branch_name = ?, base_ref = ?, updated_at = ? WHERE id = ?")
      .run(info.worktreePath, info.branch, info.baseRef, Date.now(), id);
  }

  function setWorkerFlags(id: string, patch: { keepOpen?: boolean; paused?: boolean }) {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (patch.keepOpen !== undefined) {
      sets.push("keep_open = ?");
      args.push(patch.keepOpen ? 1 : 0);
    }
    if (patch.paused !== undefined) {
      sets.push("paused = ?");
      args.push(patch.paused ? 1 : 0);
    }
    if (sets.length === 0) return;
    args.push(Date.now(), id);
    db.prepare(`UPDATE workers SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).run(...args);
  }

  function releaseWorker(id: string): boolean {
    return (
      db
        .prepare("UPDATE workers SET released_at = ?, updated_at = ? WHERE id = ? AND released_at IS NULL")
        .run(Date.now(), Date.now(), id).changes > 0
    );
  }

  /** cli 运行时：绑定 / 解绑 worker 的 PTY 句柄 */
  function setWorkerTerminal(id: string, terminalId: string | null) {
    db.prepare("UPDATE workers SET terminal_id = ?, updated_at = ? WHERE id = ?").run(terminalId, Date.now(), id);
  }

  return {
    createWorker, getWorker, listWorkers, listActiveGroupWorkers, setWorkerTask, attachWorkerWorktree, setWorkerFlags,
    releaseWorker, setWorkerTerminal
  };
}
