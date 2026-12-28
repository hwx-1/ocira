import { listVisible } from "../visible-rows.js";
import type Database from "better-sqlite3";
import { defaultGroupThreadId } from "@myagent/protocol-sdk";
import { TASK_SELECT, type TaskRow } from "./records.js";
import { type TaskRoundExecution, saveTaskRound } from "./rounds.js";

export function createTasksRepository(db: Database.Database) {
  function createTask(record: {
    id: string;
    prompt: string;
    workspacePath: string;
    /** 附加根（多根工作区）：各自独立 Git 仓库，直接访问原目录 */
    extraRoots?: string[];
    status?: "queued" | "running";
    isolation?: "local" | "worktree";
    worktreePath?: string;
    branchName?: string;
    baseRef?: string;
    worktreeState?: "active" | "applied" | "discarded";
    priority?: number;
    claimedBy?: string;
    parentTaskId?: string;
    claimMode?: "auto" | "manual";
    expertId?: string;
    attachmentIds?: string[];
    title?: string | null;
    requirePlanApproval?: boolean;
    untrustedEvent?: boolean;
    groupId?: string;
    groupThreadId?: string;
    botId?: string;
    /** 归属 worker（worker 为一等实体；缺省 = 普通任务，不受 worker 指令队列驱动） */
    workerId?: string;
    execution?: TaskRoundExecution;
  }) {
    db.transaction(() => {
      const now = Date.now();
      const groupThreadId = record.groupId ? (record.groupThreadId ?? defaultGroupThreadId(record.groupId)) : null;
      db
        .prepare(
          `INSERT INTO tasks (id, prompt, workspace_path, status, isolation, worktree_path, branch_name, base_ref, worktree_state, priority, claimed_by, parent_task_id, claim_mode, expert_id, attachment_ids, group_id, group_thread_id, bot_id, worker_id, extra_roots, title, require_plan_approval, untrusted_event, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.id,
          record.prompt,
          record.workspacePath,
          record.status ?? "running",
          record.isolation ?? "local",
          record.worktreePath ?? null,
          record.branchName ?? null,
          record.baseRef ?? null,
          record.worktreeState ?? null,
          record.priority ?? 0,
          record.claimedBy ?? null,
          record.parentTaskId ?? null,
          record.claimMode ?? "auto",
          record.expertId ?? null,
          record.attachmentIds && record.attachmentIds.length > 0 ? JSON.stringify(record.attachmentIds) : null,
          record.groupId ?? null,
          groupThreadId,
          record.botId ?? null,
          record.workerId ?? null,
          record.extraRoots && record.extraRoots.length > 0 ? JSON.stringify(record.extraRoots) : null,
          record.title ?? null,
          record.requirePlanApproval ? 1 : 0,
          record.untrustedEvent ? 1 : 0,
          now,
          now
        );
      if (record.execution) saveTaskRound(db, record.id, 1, record.execution);
    })();
  }

  function getTask(id: string): TaskRow | undefined {
    return db.prepare(`${TASK_SELECT} WHERE id = ?`).get(id) as TaskRow | undefined;
  }

  /** Batch approval may only target tasks linked to this conversation by the daemon. */
  function taskInConversation(taskId: string, kind: "chat" | "group", id: string): boolean {
    if (kind === "group") return getTask(taskId)?.groupId === id;
    return Boolean(db.prepare(`
      SELECT 1 FROM chat_messages m JOIN chat_sessions s ON m.session_id = s.id
      WHERE s.id = ? AND s.archived_at IS NULL AND s.group_id IS NULL AND m.task_id = ? LIMIT 1
    `).get(id, taskId));
  }

  function setTaskWorktreeState(id: string, state: "active" | "applied" | "discarded") {
    db.prepare("UPDATE tasks SET worktree_state = ?, updated_at = ? WHERE id = ?").run(state, Date.now(), id);
  }

  /** 延迟到计划批准后创建的工作树：补齐任务执行位置与分支信息 */
  function attachTaskWorktree(id: string, info: { worktreePath: string; branch: string; baseRef: string }) {
    db
      .prepare("UPDATE tasks SET worktree_path = ?, branch_name = ?, base_ref = ?, worktree_state = 'active', updated_at = ? WHERE id = ?")
      .run(info.worktreePath, info.branch, info.baseRef, Date.now(), id);
  }

  function renameTask(id: string, title: string | null): boolean {
    return db.prepare("UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?").run(title, Date.now(), id).changes > 0;
  }

  function setTaskPlanApproval(id: string, required: boolean): boolean {
    return db
      .prepare("UPDATE tasks SET require_plan_approval = ?, updated_at = ? WHERE id = ?")
      .run(required ? 1 : 0, Date.now(), id).changes > 0;
  }

  function updateTaskStatus(id: string, status: TaskRow["status"]) {
    db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
  }

  function listTasks(limit = 50, includeGroupTasks = true, visible?: (row: TaskRow) => boolean) {
    return listByArchive(false, limit, includeGroupTasks, visible);
  }

  function listByArchive(archived: boolean, limit: number, includeGroupTasks: boolean, visible?: (row: TaskRow) => boolean) {
    // 最近活跃优先：老会话里再发一条消息（updated_at 被刷新）也会排回最前面，
    // 同时也避免续跑过的老任务因为 created_at 太早被 limit 截掉。
    const order = archived ? "archived_at DESC" : "(CASE WHEN updated_at > created_at THEN updated_at ELSE created_at END) DESC, created_at DESC";
    const sql = `${TASK_SELECT} WHERE archived_at IS ${archived ? "NOT " : ""}NULL ${includeGroupTasks ? "" : "AND group_id IS NULL"} ORDER BY ${order}`;
    return listVisible(db, sql, [], limit, visible);
  }

  /** Cleanup must not mistake a task outside the sidebar's existing limit for an orphan. */
  function listTaskWorktrees(): Pick<TaskRow, "id" | "status" | "worktreePath" | "worktreeState" | "updatedAt">[] {
    return db.prepare(
      "SELECT id, status, worktree_path as worktreePath, worktree_state as worktreeState, updated_at as updatedAt FROM tasks WHERE worktree_path IS NOT NULL"
    ).all() as Pick<TaskRow, "id" | "status" | "worktreePath" | "worktreeState" | "updatedAt">[];
  }

  /** Select candidate IDs only. The paired client still needs a live scope and matching receipt. */
  function listBotReviewCandidates() {
    return db.prepare(`SELECT t.id AS taskId
      FROM bot_run_receipts r JOIN bot_runs b ON b.id=r.run_id
      JOIN task_checkpoints c ON c.attempt_id=r.attempt_id AND c.task_id=b.task_id
      JOIN tasks t ON t.id=c.task_id AND t.round=c.round AND t.bot_id=b.bot_id
      WHERE t.archived_at IS NULL AND t.group_id IS NULL AND t.status='completed' AND b.status='completed'
        AND NOT EXISTS (SELECT 1 FROM github_check_sources g WHERE g.run_id=b.id AND g.superseded=1)
      ORDER BY r.decision IS NULL DESC, b.updated_at DESC, r.id DESC LIMIT 200`).all() as { taskId: string }[];
  }

  /** 已归档任务（设置页「已归档会话」）；按归档时间倒序 */
  function listArchivedTasks(limit = 100, includeGroupTasks = true, visible?: (row: TaskRow) => boolean) {
    return listByArchive(true, limit, includeGroupTasks, visible);
  }

  /** 归档 / 取消归档（archived = false 时同时清掉归档时间） */
  function setTaskArchived(id: string, archived: boolean): boolean {
    return (
      db
        .prepare("UPDATE tasks SET archived_at = ?, updated_at = ? WHERE id = ?")
        .run(archived ? Date.now() : null, Date.now(), id).changes > 0
    );
  }

  /**
   * 进程重启后的任务恢复语义：
   * - running → interrupted（执行现场已丢失）
   * - queued 且已被认领 → 释放认领、保留 queued（回到共享队列等待重新派发）
   * - queued 未认领 → 原样保留（持久化积压任务跨重启存活，由派发泵恢复消化）
   */
  function listRunningTaskIds(): string[] {
    return (db.prepare("SELECT id FROM tasks WHERE status = 'running'").all() as Array<{ id: string }>).map((row) => row.id);
  }

  function markRunningTasksInterrupted(): number {
    db.prepare("UPDATE tasks SET claimed_by = NULL, updated_at = ? WHERE status = 'queued' AND claimed_by IS NOT NULL").run(Date.now());
    return db.prepare("UPDATE tasks SET status = 'interrupted', updated_at = ? WHERE status = 'running'").run(Date.now()).changes;
  }

  /** 某任务派生的子任务列表（task.query 无参时按父任务聚合） */
  function listChildTasks(parentTaskId: string): TaskRow[] {
    return db.prepare(`${TASK_SELECT} WHERE parent_task_id = ? ORDER BY created_at ASC`).all(parentTaskId) as TaskRow[];
  }

  return {
    createTask, getTask, taskInConversation, setTaskWorktreeState, attachTaskWorktree, renameTask,
    setTaskPlanApproval, updateTaskStatus, listTasks, listTaskWorktrees, listBotReviewCandidates,
    listArchivedTasks, setTaskArchived, listRunningTaskIds, markRunningTasksInterrupted, listChildTasks
  };
}
