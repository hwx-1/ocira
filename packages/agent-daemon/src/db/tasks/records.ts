import type Database from "better-sqlite3";
import { simplifyTaskTitle } from "@myagent/protocol-sdk";

/** Round 1 may be gone. Keep its prompt empty for replay, and derive the
 * navigation label from the first remaining user turn, never model context. */
export function visibleTaskTitle(db: Database.Database, id: string, title: string | null, prompt?: string) {
  if (title?.trim()) return title;
  const first = prompt || (db.prepare(`SELECT content FROM task_transcript
    WHERE task_id=? AND role='user' AND content<>'' ORDER BY round,id LIMIT 1`)
    .get(id) as { content: string } | undefined)?.content;
  return first ? simplifyTaskTitle(first) || null : null;
}

export const TASK_SELECT =
  "SELECT id, prompt, title, require_plan_approval as requirePlanApproval, untrusted_event as untrustedEvent, workspace_path as workspacePath, status, isolation, worktree_path as worktreePath, branch_name as branchName, base_ref as baseRef, worktree_state as worktreeState, round, priority, claimed_by as claimedBy, lease_token as leaseToken, lease_expires_at as leaseExpiresAt, lease_epoch as leaseEpoch, parent_task_id as parentTaskId, claim_mode as claimMode, expert_id as expertId, attachment_ids as attachmentIdsJson, group_id as groupId, group_thread_id as groupThreadId, bot_id as botId, worker_id as workerId, extra_roots as extraRootsJson, archived_at as archivedAt, created_at as createdAt, updated_at as updatedAt, MAX(created_at, COALESCE((SELECT created_at FROM task_transcript WHERE task_id = tasks.id AND content <> '' ORDER BY created_at DESC LIMIT 1), created_at)) as lastConversationAt FROM tasks";

export interface TaskRow {
  id: string;
  prompt: string;
  title: string | null;
  requirePlanApproval: number;
  untrustedEvent: number;
  workspacePath: string;
  status: "queued" | "running" | "waiting_input" | "completed" | "failed" | "cancelled" | "interrupted";
  isolation: "local" | "worktree";
  worktreePath: string | null;
  branchName: string | null;
  baseRef: string | null;
  worktreeState: "active" | "applied" | "discarded" | null;
  round: number;
  priority: number;
  claimedBy: string | null;
  leaseToken?: string | null;
  leaseExpiresAt?: number | null;
  leaseEpoch?: number;
  parentTaskId: string | null;
  claimMode: "auto" | "manual";
  expertId: string | null;
  attachmentIdsJson: string | null;
  /** 附加根 JSON 数组字符串（null = 单根） */
  extraRootsJson: string | null;
  groupId: string | null;
  groupThreadId?: string | null;
  botId: string | null;
  /** 归属 worker（null = 普通任务） */
  workerId: string | null;
  /** 归档时间（null = 未归档）；归档任务不进侧栏列表与共享队列 */
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastConversationAt?: number;
}
