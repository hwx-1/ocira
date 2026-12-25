import type Database from "better-sqlite3";
import type { GroupBoardProposal } from "@myagent/protocol-sdk";
import { GROUP_BOARD_TASK_SELECT, type GroupBoardTaskRow, type GroupBoardTaskRaw, parseGroupBoardTask } from "./board-records.js";
import type { createBoardRepository } from "./board.js";

export function createProposalsRepository(
  db: Database.Database,
  board: Pick<ReturnType<typeof createBoardRepository>, "getGroupBoardTask" | "findGroupBoardTaskByTaskId">
) {
  function createGroupProposal(row: {
    id: string; groupId: string; publisher: string; instruction: string; proposal: GroupBoardProposal; key: string;
  }): { task: GroupBoardTaskRow; created: boolean } {
    const now = Date.now();
    const created = db.prepare(`INSERT INTO group_board_tasks
      (id, group_id, title, instruction, publisher, status, proposal, proposal_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending_approval', ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
      .run(row.id, row.groupId, row.proposal.plan.goal.slice(0, 120), row.instruction, row.publisher,
        JSON.stringify(row.proposal), row.key, now, now).changes === 1;
    if (created) return { task: board.getGroupBoardTask(row.id)!, created };
    const prior = db.prepare(`${GROUP_BOARD_TASK_SELECT} WHERE group_id = ? AND proposal IS NOT NULL
      AND (json_extract(proposal, '$.sourceMessageId') = ? OR (proposal_key = ? AND status NOT IN ('completed','failed','cancelled')))
      ORDER BY json_extract(proposal, '$.sourceMessageId') = ? DESC LIMIT 1`)
      .get(row.groupId, row.proposal.sourceMessageId, row.key, row.proposal.sourceMessageId) as GroupBoardTaskRaw | undefined;
    if (!prior) throw new Error("任务 ID 冲突");
    return { task: parseGroupBoardTask(prior), created };
  }

  function updateGroupProposal(
    id: string, revision: number, status: "revising" | "pending_approval" | "approved",
    proposal: GroupBoardProposal, instruction: string
  ): GroupBoardTaskRow {
    const changed = db.prepare(`UPDATE group_board_tasks
      SET title = ?, instruction = ?, proposal = ?, status = ?, updated_at = ?
      WHERE id = ? AND status = ? AND task_id IS NULL AND json_extract(proposal, '$.revision') = ?`)
      .run(proposal.plan.goal.slice(0, 120), instruction, JSON.stringify(proposal), status, Date.now(), id,
        status === "pending_approval" ? "revising" : "pending_approval", revision).changes;
    if (!changed) throw new Error("审批状态或方案版本已变化，请刷新任务板");
    return board.getGroupBoardTask(id)!;
  }

  function queueGroupProposal(id: string) {
    return db.prepare(`UPDATE group_board_tasks SET status = 'queued', updated_at = ?
      WHERE id = ? AND status = 'approved' AND task_id IS NULL AND json_extract(proposal, '$.approvedAt') IS NOT NULL`)
      .run(Date.now(), id).changes === 1;
  }

  /** 必须在写入 worker、task 和首条指令的同一事务中调用，提交后才允许启动执行。 */
  function bindGroupProposal(id: string, groupId: string, botId: string, taskId: string) {
    const bound = db.prepare(`UPDATE group_board_tasks SET claimed_by_bot_id = ?, task_id = ?, updated_at = ?
      WHERE id = ? AND group_id = ? AND status = 'queued' AND task_id IS NULL
        AND json_extract(proposal, '$.approvedAt') IS NOT NULL AND json_extract(proposal, '$.plan.suggestedBotId') = ?`)
      .run(botId, taskId, Date.now(), id, groupId, botId).changes;
    if (!bound) throw new Error("任务未经批准或已派发");
  }

  function startGroupProposal(taskId: string): GroupBoardTaskRow | undefined {
    const changed = db.prepare(`UPDATE group_board_tasks SET status = 'running', updated_at = ?
      WHERE task_id = ? AND status = 'queued' AND proposal IS NOT NULL`).run(Date.now(), taskId).changes;
    return changed ? board.findGroupBoardTaskByTaskId(taskId) : undefined;
  }

  return {
    createGroupProposal, updateGroupProposal, queueGroupProposal, bindGroupProposal, startGroupProposal
  };
}
