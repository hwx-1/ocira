import type Database from "better-sqlite3";

export function createApprovalsRepository(db: Database.Database) {
  function createApproval(record: { id: string; taskId: string; attemptId?: string; actionType: string; summary: string; payload: unknown }) {
    const stmt = db.prepare(`
      INSERT INTO approvals (id, task_id, attempt_id, action_type, summary, payload, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
    `);
    stmt.run(record.id, record.taskId, record.attemptId ?? null, record.actionType, record.summary, JSON.stringify(record.payload), Date.now());
  }

  function resolveApproval(id: string, approved: boolean, resolvedBy = "user") {
    const stmt = db.prepare(`
      UPDATE approvals SET status = ?, resolved_by = ?, resolved_at = ? WHERE id = ? AND status = 'pending'
    `);
    return stmt.run(approved ? "approved" : "rejected", resolvedBy, Date.now(), id).changes === 1;
  }

  function getApproval(approvalId: string): { taskId: string; actionType: string; status: string } | undefined {
    const row = db
      .prepare("SELECT task_id as taskId, action_type as actionType, status FROM approvals WHERE id = ?")
      .get(approvalId) as { taskId: string; actionType: string; status: string } | undefined;
    return row;
  }

  function listPendingApprovals() {
    const rows = db
      .prepare("SELECT id, task_id, action_type, summary, payload, created_at FROM approvals WHERE status = 'pending' ORDER BY created_at ASC")
      .all() as { id: string; task_id: string; action_type: string; summary: string; payload: string; created_at: number }[];
    return rows.map((r) => ({
      approvalId: r.id,
      taskId: r.task_id,
      actionType: r.action_type,
      summary: r.summary,
      payload: JSON.parse(r.payload),
      createdAt: r.created_at
    }));
  }

  /** 进程重启后，过期上一进程遗留的挂起审批（内存 Promise 已丢失，无法再被唤醒），返回被过期的审批。 */
  function expireStaleApprovalRecords(): Array<{ approvalId: string; taskId: string; actionType: string; payload: Record<string, unknown> }> {
    const pending = listPendingApprovals();
    const result = db
      .prepare("UPDATE approvals SET status = 'expired', resolved_by = 'daemon-restart', resolved_at = ? WHERE status = 'pending'")
      .run(Date.now());
    if (result.changes === 0) return [];
    return pending.map((approval) => ({
      approvalId: approval.approvalId,
      taskId: approval.taskId,
      actionType: approval.actionType,
      payload: approval.payload
    }));
  }

  function expireStaleApprovals(): number {
    return expireStaleApprovalRecords().length;
  }

  return {
    createApproval, resolveApproval, getApproval, listPendingApprovals, expireStaleApprovalRecords,
    expireStaleApprovals
  };
}
