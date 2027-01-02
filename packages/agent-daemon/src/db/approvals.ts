import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { ApprovalConversation, McpPersistentGrantView } from "@myagent/protocol-sdk";
import type { TaskRow } from "./tasks/records.js";

export function createApprovalsRepository(db: Database.Database) {
  /** Derive the grant from the daemon's own conversation links, never a client-supplied project or task. */
  function approvalConversation(task: TaskRow): ApprovalConversation | undefined {
    if (task.groupId) {
      if (!task.groupThreadId || !db.prepare("SELECT 1 FROM group_threads WHERE id = ? AND group_id = ?")
        .get(task.groupThreadId, task.groupId)) return;
      return { kind: "groupThread", id: task.groupThreadId };
    }
    const links = db.prepare(`
      SELECT DISTINCT m.session_id id, s.archived_at, s.group_id, s.id present
      FROM chat_messages m LEFT JOIN chat_sessions s ON m.session_id = s.id
      WHERE m.task_id = ? LIMIT 2
    `).all(task.id) as { id: string; archived_at: number | null; group_id: string | null; present: string | null }[];
    if (!links.length) return { kind: "task", id: task.id };
    // Ambiguous, deleted and archived conversations must not acquire a task-level fallback.
    if (links.length === 1 && links[0].present && !links[0].archived_at && !links[0].group_id) {
      return { kind: "chat", id: links[0].id };
    }
  }

  function conversationGrant(owner: string, scope: ApprovalConversation): string | undefined {
    const row = db.prepare("SELECT approval_id FROM conversation_approval_grants WHERE owner = ? AND kind = ? AND conversation_id = ?")
      .get(owner, scope.kind, scope.id) as { approval_id: string } | undefined;
    return row?.approval_id;
  }

  function grantConversation(owner: string, scope: ApprovalConversation, approvalId: string) {
    db.prepare(`INSERT INTO conversation_approval_grants (owner, kind, conversation_id, approval_id, granted_at)
      VALUES (?, ?, ?, ?, ?)`).run(owner, scope.kind, scope.id, approvalId, Date.now());
  }

  function revokeConversation(owner: string, scope: ApprovalConversation) {
    return db.prepare("DELETE FROM conversation_approval_grants WHERE owner = ? AND kind = ? AND conversation_id = ?")
      .run(owner, scope.kind, scope.id).changes === 1;
  }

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

  function grantMcpRule(input: {
    owner: string;
    scopeKind: "server-readonly" | "tool";
    serverKey: string;
    serverName: string;
    toolName?: string;
  }): McpPersistentGrantView {
    const owner = input.owner.trim();
    const serverKey = input.serverKey.trim().slice(0, 200);
    const serverName = input.serverName.trim().slice(0, 128) || serverKey;
    const toolName = input.scopeKind === "tool" ? (input.toolName ?? "").trim().slice(0, 160) : "";
    if (!owner || !serverKey || (input.scopeKind === "tool" && !toolName)) {
      throw new Error("无效的 MCP 持久授权规则");
    }
    const now = Date.now();
    const id = `mg_${randomUUID().slice(0, 10)}`;
    db.prepare(`
      INSERT INTO mcp_tool_grants (id, owner, scope_kind, server_key, server_name, tool_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner, scope_kind, server_key, tool_name)
      DO UPDATE SET server_name = excluded.server_name, created_at = excluded.created_at
    `).run(id, owner, input.scopeKind, serverKey, serverName, toolName, now);
    const saved = db.prepare(`
      SELECT id, scope_kind as scopeKind, server_key as serverKey, server_name as serverName, tool_name as toolName, created_at as createdAt
      FROM mcp_tool_grants
      WHERE owner = ? AND scope_kind = ? AND server_key = ? AND tool_name = ?
    `).get(owner, input.scopeKind, serverKey, toolName) as {
      id: string; scopeKind: "server-readonly" | "tool"; serverKey: string; serverName: string; toolName: string; createdAt: number;
    };
    return {
      id: saved.id,
      scopeKind: saved.scopeKind,
      serverKey: saved.serverKey,
      serverName: saved.serverName,
      ...(saved.toolName ? { toolName: saved.toolName } : {}),
      createdAt: saved.createdAt
    };
  }

  function hasMcpRule(owner: string, serverKeys: readonly string[], toolName: string, readOnly: boolean): boolean {
    if (!owner || !serverKeys.length) return false;
    const uniqueKeys = [...new Set(serverKeys.map((k) => k.trim()).filter(Boolean))];
    if (!uniqueKeys.length) return false;
    const placeholders = uniqueKeys.map(() => "?").join(", ");
    const toolMatch = db.prepare(`
      SELECT 1 FROM mcp_tool_grants
      WHERE owner = ? AND scope_kind = 'tool' AND server_key IN (${placeholders}) AND tool_name = ?
      LIMIT 1
    `).get(owner, ...uniqueKeys, toolName);
    if (toolMatch) return true;
    if (readOnly) {
      const roMatch = db.prepare(`
        SELECT 1 FROM mcp_tool_grants
        WHERE owner = ? AND scope_kind = 'server-readonly' AND server_key IN (${placeholders})
        LIMIT 1
      `).get(owner, ...uniqueKeys);
      if (roMatch) return true;
    }
    return false;
  }

  function listMcpRules(owner?: string): McpPersistentGrantView[] {
    const rows = (owner
      ? db.prepare(`
          SELECT id, scope_kind as scopeKind, server_key as serverKey, server_name as serverName, tool_name as toolName, created_at as createdAt
          FROM mcp_tool_grants WHERE owner = ? ORDER BY created_at DESC
        `).all(owner)
      : db.prepare(`
          SELECT id, scope_kind as scopeKind, server_key as serverKey, server_name as serverName, tool_name as toolName, created_at as createdAt
          FROM mcp_tool_grants ORDER BY created_at DESC
        `).all()) as Array<{
      id: string; scopeKind: "server-readonly" | "tool"; serverKey: string; serverName: string; toolName: string; createdAt: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      scopeKind: row.scopeKind,
      serverKey: row.serverKey,
      serverName: row.serverName,
      ...(row.toolName ? { toolName: row.toolName } : {}),
      createdAt: row.createdAt
    }));
  }

  function revokeMcpRule(id: string, owner?: string): boolean {
    return owner
      ? db.prepare("DELETE FROM mcp_tool_grants WHERE id = ? AND owner = ?").run(id, owner).changes > 0
      : db.prepare("DELETE FROM mcp_tool_grants WHERE id = ?").run(id).changes > 0;
  }

  function clearMcpRules(owner?: string): number {
    return owner
      ? db.prepare("DELETE FROM mcp_tool_grants WHERE owner = ?").run(owner).changes
      : db.prepare("DELETE FROM mcp_tool_grants").run().changes;
  }

  return {
    approvalConversation, conversationGrant, grantConversation, revokeConversation,
    grantMcpRule, hasMcpRule, listMcpRules, revokeMcpRule, clearMcpRules,
    createApproval, resolveApproval, getApproval, listPendingApprovals, expireStaleApprovalRecords,
    expireStaleApprovals
  };
}
