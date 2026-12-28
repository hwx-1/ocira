import { fileKey } from "../sandbox/file-version.js";
import { daemonDb as db } from "../db/sqlite.js";
import { recordFileWrite } from "../system/task-checkpoint.js";
import type { FileIssue, FileOperation, FileState } from "./decision.js";

const active = `EXISTS (SELECT 1 FROM task_attempts a JOIN tasks t ON t.id=a.task_id AND t.round=a.round
  WHERE a.id=? AND a.task_id=? AND a.status='running' AND a.intent IS NULL AND t.status='running')`;

/** Read-only denials and invalid proposals never reach the approval service.
 * Keep their outcome in the same journal, without manufacturing an approval. */
export function recordPreflightFailure(taskId: string, attemptId: string, root: string, target: string,
  reason: "write_failed" | "read_only") {
  db.db.prepare(`INSERT INTO task_file_operations(attempt_id,target_key,state,reason,transition_order,updated_at)
    SELECT ?,?,?,?,1+(SELECT COALESCE(MAX(transition_order),0) FROM task_file_operations WHERE attempt_id=?),?
    WHERE ` + active).run(attemptId, fileKey(root, target), reason === "read_only" ? "denied" : "failed", reason,
      attemptId, Date.now(), attemptId, taskId);
}

/** The approval holds the canonical path. The journal keeps only a correlation key, not
 * prompts, arbitrary tool arguments or a second copy of the proposed file contents. */
export function openFileOperation(taskId: string, attemptId: string, approvalId: string, root: string, target: string) {
  const key = fileKey(root, target);
  const result = db.db.prepare(`INSERT INTO task_file_operations(attempt_id,approval_id,target_key,state,updated_at)
    SELECT ?,?,?,'requested',? WHERE ` + active).run(attemptId, approvalId, key, Date.now(), attemptId, taskId);
  if (!result.changes) throw new Error("任务已被替换，未发起文件操作");
  const transition = (from: FileState, next: FileState, reason?: FileIssue, before?: string | null, after?: string) =>
    db.db.prepare(`UPDATE task_file_operations SET state=?,reason=?,updated_at=?,
      before_version=COALESCE(?,before_version), after_version=COALESCE(?,after_version),
      transition_order=1+(SELECT COALESCE(MAX(transition_order),0) FROM task_file_operations WHERE attempt_id=?)
      WHERE approval_id=? AND attempt_id=? AND state=? AND ` + active)
      .run(next, reason ?? null, Date.now(), before ?? null, after ?? null, attemptId,
        approvalId, attemptId, from, attemptId, taskId).changes === 1;
  return {
    resolve: (failure?: FileIssue) => transition("requested", failure ? "denied" : "approved", failure),
    reject: (failure: FileIssue) => failure === "write_failed" ? transition("writing", "failed", failure) : failure === "conflict"
      ? transition("approved", "conflict", failure) || transition("writing", "conflict", failure)
      : transition("approved", "denied", failure),
    begin: (before: string | null) => db.transaction(() => {
      const granted = db.db.prepare(`SELECT 1 FROM approvals WHERE id=? AND task_id=? AND attempt_id=?
        AND action_type='fs.writeFile' AND status='approved' AND file_result IS NULL`).get(approvalId, taskId, attemptId);
      return !!granted && transition("approved", "writing", undefined, before);
    }),
    applied(version: string) {
      try {
        db.transaction(() => {
          if (!recordFileWrite(taskId, attemptId, approvalId) || !transition("writing", "applied", undefined, undefined, version)) {
            throw new Error("无法核对本次写入回执");
          }
        });
        return true;
      } catch {
        // The pre-write marker survives. Never replay an operation after crossing the I/O boundary.
        return false;
      }
    }
  };
}

export function fileOperations(attemptId: string): FileOperation[] {
  return db.db.prepare(`SELECT target_key AS key,state,reason,after_version AS version FROM task_file_operations
    WHERE attempt_id=? ORDER BY transition_order,id`).all(attemptId) as FileOperation[];
}
