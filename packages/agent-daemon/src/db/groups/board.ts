import type Database from "better-sqlite3";
import type { GroupBoardTaskProgress } from "@myagent/protocol-sdk";
import { GROUP_BOARD_TASK_SELECT, type GroupBoardTaskRow, type GroupBoardTaskRaw, parseGroupBoardTask } from "./board-records.js";
import type { createGroupsRepository } from "./groups.js";
import type { createBotsRepository } from "../bots/profiles.js";

// Shared SQL for directed and automatic claim. Recheck the authoritative
// predecessor at UPDATE time, even if a stale client thought the item was open.
const BOARD_CLAIMABLE = `plan_source IS NULL AND status='open' AND claimed_by_bot_id IS NULL AND proposal IS NULL
  AND (assignee_bot_id IS NULL OR assignee_bot_id=?)
  AND (prerequisite_id IS NULL OR EXISTS (
    SELECT 1 FROM group_board_tasks parent WHERE parent.id=group_board_tasks.prerequisite_id
      AND parent.group_id=group_board_tasks.group_id AND parent.status='completed'
  ))`;

export function createBoardRepository(
  db: Database.Database,
  groups: Pick<ReturnType<typeof createGroupsRepository>, "listGroupMembers">,
  bots: Pick<ReturnType<typeof createBotsRepository>, "getBot">
) {
  function createGroupBoardTask(row: {
    id: string; groupId: string; title: string; instruction: string; publisher?: string;
    prerequisiteId?: string; assigneeBotId?: string;
  }): GroupBoardTaskRow {
    // Edges are immutable and can only point to an existing item. A new id
    // therefore cannot introduce a cycle, including in a multi-create transaction.
    return db.transaction(() => {
      const now = Date.now();
      const parent = row.prerequisiteId ? getGroupBoardTask(row.prerequisiteId) : undefined;
      if (row.prerequisiteId !== undefined && (!parent || parent.groupId !== row.groupId || parent.id === row.id)) {
        throw new Error("前置任务必须是本群已有的其他任务");
      }
      if (parent && ["failed", "cancelled"].includes(parent.status)) throw new Error("前置任务已失败或取消，请重新选择");
      if (row.assigneeBotId !== undefined && (!groups.listGroupMembers(row.groupId).includes(row.assigneeBotId)
          || !bots.getBot(row.assigneeBotId)?.enabled)) throw new Error("指定成员不在本群或已停用");
      db.prepare(`INSERT INTO group_board_tasks
        (id, group_id, title, instruction, publisher, status, prerequisite_id, assignee_bot_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(row.id, row.groupId, row.title, row.instruction, row.publisher ?? "user",
          parent && parent.status !== "completed" ? "waiting_dependency" : "open",
          row.prerequisiteId ?? null, row.assigneeBotId ?? null, now, now);
      return getGroupBoardTask(row.id)!;
    })();
  }

  /** 派活桥接：task/worker 已创建后直接落一条已认领的任务板记录（同 taskId 幂等）。 */
  function createDispatchedBoardTask(row: {
    id: string; groupId: string; title: string; instruction: string;
    publisher: string; botId: string; taskId: string;
  }): GroupBoardTaskRow {
    return db.transaction(() => {
      const existing = findGroupBoardTaskByTaskId(row.taskId);
      if (existing) return existing;
      if (!groups.listGroupMembers(row.groupId).includes(row.botId) || !bots.getBot(row.botId)?.enabled) {
        throw new Error("指定成员不在本群或已停用");
      }
      const now = Date.now();
      db.prepare(`INSERT INTO group_board_tasks
        (id, group_id, title, instruction, publisher, status, claimed_by_bot_id, task_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'claimed', ?, ?, ?, ?)`)
        .run(row.id, row.groupId, row.title, row.instruction, row.publisher, row.botId, row.taskId, now, now);
      return getGroupBoardTask(row.id)!;
    })();
  }

  /** Publish a model's proposed output without treating it as a worker receipt.
   * Worktree commit, cancellation, approval or validation can still fail. */
  function submitGroupBoardOutput(id: string, taskId: string, output: string, error: string | null = null) {
    const changed = db.prepare(`UPDATE group_board_tasks SET status='submitted', output=?, error=?, updated_at=?
      WHERE id=? AND task_id=? AND status='claimed'
        AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = group_board_tasks.task_id AND t.status = 'running'
          AND t.bot_id = group_board_tasks.claimed_by_bot_id AND t.group_id = group_board_tasks.group_id)`)
      .run(output, error, Date.now(), id, taskId);
    return changed.changes === 1 ? getGroupBoardTask(id) : undefined;
  }

  /** A question, edit or follow-up invalidates the draft, while retaining ownership. */
  function resetGroupBoardSubmission(taskId: string) {
    const changed = db.prepare(`UPDATE group_board_tasks SET status='claimed', output=NULL, error=NULL, updated_at=?
      WHERE task_id=? AND status='submitted'`).run(Date.now(), taskId);
    return changed.changes ? findGroupBoardTaskByTaskId(taskId) : undefined;
  }

  /** Resolve waiting descendants, including a chain blocked by a failed parent.
   * This is idempotent so startup can replay it after a process interruption. */
  function resolveGroupBoardDependencies(groupId: string): GroupBoardTaskRow[] {
    return db.transaction(() => {
      const changed: GroupBoardTaskRow[] = [];
      const wake = db.prepare(`UPDATE group_board_tasks SET status = ?, error = ?, updated_at = ?, completed_at = ?
        WHERE id = ? AND group_id = ? AND status = 'waiting_dependency'`);
      const waiting = db.prepare(`SELECT c.id, p.status, p.title
        FROM group_board_tasks c LEFT JOIN group_board_tasks p ON p.id=c.prerequisite_id AND p.group_id=c.group_id
        WHERE c.group_id=? AND c.plan_source IS NULL AND c.status='waiting_dependency'
          AND (p.id IS NULL OR p.status IN ('completed','failed','cancelled'))`);
      for (;;) {
        const rows = waiting.all(groupId) as { id: string; status: string | null; title: string | null }[];
        if (!rows.length) break;
        const now = Date.now();
        for (const row of rows) {
          const ready = row.status === "completed";
          const reason = row.status === "cancelled" ? "已取消" : row.status === "failed" ? "失败" : "已不存在";
          const error = ready ? null : `前置任务「${row.title ?? "未知"}」${reason}，未派发。`;
          if (wake.run(ready ? "open" : "failed", error, now, ready ? null : now, row.id, groupId).changes) {
            changed.push(getGroupBoardTask(row.id)!);
          }
        }
      }
      return changed;
    })();
  }

  function getGroupBoardTask(id: string): GroupBoardTaskRow | undefined {
    const row = db.prepare(`${GROUP_BOARD_TASK_SELECT} WHERE id = ?`).get(id) as GroupBoardTaskRaw | undefined;
    return row ? parseGroupBoardTask(row) : undefined;
  }

  function listGroupBoardTasks(groupId: string): GroupBoardTaskRow[] {
    const rows = db
      .prepare(`${GROUP_BOARD_TASK_SELECT} WHERE group_id = ? ORDER BY created_at ASC`)
      .all(groupId) as GroupBoardTaskRaw[];
    return rows.map(parseGroupBoardTask);
  }

  /** 执行任务（worker task）反查其认领的任务板条目：任务终态时回写任务板状态 */
  function findGroupBoardTaskByTaskId(taskId: string): GroupBoardTaskRow | undefined {
    const row = db
      .prepare(`${GROUP_BOARD_TASK_SELECT} WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(taskId) as GroupBoardTaskRaw | undefined;
    return row ? parseGroupBoardTask(row) : undefined;
  }

  /** 定向认领：条件 UPDATE 即互斥锁，同一条任务只会被一个 Bot 认领成功 */
  function claimGroupBoardTask(id: string, groupId: string, botId: string, taskId?: string | null): boolean {
    return (
      db
        .prepare(
          `UPDATE group_board_tasks SET status = 'claimed', claimed_by_bot_id = ?, task_id = ?, updated_at = ?
           WHERE id = ? AND group_id = ? AND ${BOARD_CLAIMABLE}
             AND NOT EXISTS (SELECT 1 FROM group_board_tasks prior WHERE prior.task_id = ?)`
        )
        .run(botId, taskId ?? null, Date.now(), id, groupId, botId, taskId ?? null).changes === 1
    );
  }

  /** 自动认领群内最早一条未认领任务（先到先得） */
  function claimNextGroupBoardTask(groupId: string, botId: string, taskId?: string | null): GroupBoardTaskRow | undefined {
    const tx = db.transaction((): GroupBoardTaskRow | undefined => {
      const next = db
        .prepare(
          `SELECT id FROM group_board_tasks WHERE group_id = ? AND ${BOARD_CLAIMABLE}
           ORDER BY assignee_bot_id IS NULL, created_at ASC, rowid ASC LIMIT 1`
        )
        .get(groupId, botId) as { id: string } | undefined;
      if (!next) return undefined;
      return claimGroupBoardTask(next.id, groupId, botId, taskId) ? getGroupBoardTask(next.id) : undefined;
    });
    return tx();
  }

  function appendGroupBoardTaskProgress(id: string, entry: GroupBoardTaskProgress): GroupBoardTaskRow | undefined {
    const row = getGroupBoardTask(id);
    if (!row || (row.status !== "claimed" && row.status !== "running")) return undefined;
    const progress = [...row.progress, entry];
    db.prepare("UPDATE group_board_tasks SET progress = ?, updated_at = ? WHERE id = ? AND status IN ('claimed','running')").run(JSON.stringify(progress), Date.now(), id);
    return getGroupBoardTask(id);
  }

  function setGroupBoardTaskPendingApproval(id: string, summary: string): GroupBoardTaskRow | undefined {
    const row = getGroupBoardTask(id);
    if (!row || ["completed", "cancelled", "failed"].includes(row.status)) return undefined;
    const now = Date.now();
    const progress = [...row.progress, { phase: "decision_gate", summary, timestamp: now }];
    db
      .prepare("UPDATE group_board_tasks SET status = 'pending_approval', progress = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(progress), now, id);
    return getGroupBoardTask(id);
  }

  function reviewGroupBoardTask(
    id: string,
    decision: "approved" | "revising",
    note?: string | null
  ): GroupBoardTaskRow | undefined {
    const row = getGroupBoardTask(id);
    if (!row || row.planSourceId) return undefined;
    if (!["pending_approval", "submitted", "claimed", "running", "completed", "failed", "revising"].includes(row.status)) {
      return undefined;
    }
    const now = Date.now();
    const summary = decision === "approved"
      ? (note?.trim() ? `审核通过：${note.trim()}` : "审核通过")
      : (note?.trim() ? `退回修订：${note.trim()}` : "退回修订");
    const progress = [...row.progress, { phase: decision === "approved" ? "approved" : "revising", summary, timestamp: now }];
    const nextStatus = decision === "approved" ? "approved" : "revising";
    db
      .prepare("UPDATE group_board_tasks SET status = ?, progress = ?, updated_at = ? WHERE id = ?")
      .run(nextStatus, JSON.stringify(progress), now, id);
    return getGroupBoardTask(id);
  }

  /** 审批前只允许取消，运行结果仅能结算一次。 */
  function finishGroupBoardTask(
    id: string,
    status: "completed" | "failed" | "cancelled",
    output?: string | null,
    error?: string | null
  ): GroupBoardTaskRow | undefined {
    const now = Date.now();
    const changed = db
      .prepare(
        `UPDATE group_board_tasks SET status = ?, output = ?, error = ?, updated_at = ?, completed_at = ?
         WHERE id = ? AND (status IN ('claimed', 'submitted', 'running')
           OR (plan_source IS NULL AND status IN ('pending_approval','revising','approved') AND task_id IS NOT NULL)
           OR (status = 'queued' AND (? <> 'completed' OR task_id IS NOT NULL))
           OR (status IN ('open','waiting_dependency','pending_approval','revising','approved') AND ? = 'cancelled'))`
      )
      .run(status, output ?? null, error ?? null, now, now, id, status, status).changes;
    return changed === 1 ? getGroupBoardTask(id) : undefined;
  }

  function deleteGroupBoardTask(id: string): boolean {
    return db.prepare(`DELETE FROM group_board_tasks WHERE id = ?
      AND status IN ('completed','failed','cancelled')
      AND NOT EXISTS (SELECT 1 FROM group_plans p WHERE p.source_id=group_board_tasks.plan_source
        AND p.state NOT IN ('completed','cancelled'))
      AND NOT EXISTS (SELECT 1 FROM group_board_tasks child WHERE child.prerequisite_id=group_board_tasks.id
        AND child.group_id=group_board_tasks.group_id AND child.status NOT IN ('completed','failed','cancelled'))`).run(id).changes > 0;
  }

  return {
    createGroupBoardTask, createDispatchedBoardTask, submitGroupBoardOutput, resetGroupBoardSubmission,
    resolveGroupBoardDependencies, getGroupBoardTask, listGroupBoardTasks, findGroupBoardTaskByTaskId,
    claimGroupBoardTask, claimNextGroupBoardTask, appendGroupBoardTaskProgress,
    setGroupBoardTaskPendingApproval, reviewGroupBoardTask, finishGroupBoardTask, deleteGroupBoardTask
  };
}
