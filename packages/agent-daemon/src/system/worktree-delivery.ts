import { validatedApplication } from "./run-candidates.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { MergeStrategy } from "@myagent/protocol-sdk";
import { daemonDb as db, type TaskRow } from "../db/sqlite.js";
import {
  applicationTarget, applyWorktreeToWorkspace, repoRootOf, reviewWorktree,
  type WorktreeApplyResult, type WorktreeInfo
} from "../sandbox/git-worktree.js";

interface Delivery {
  result: WorktreeApplyResult;
  target: ReturnType<typeof applicationTarget>;
  strategy: MergeStrategy;
  round: number;
}

function record(taskId: string, operationId: string, delivery: Delivery) {
  return db.db.transaction(() => {
    const task = db.getTask(taskId);
    if (!task || task.round !== delivery.round || task.worktreeState !== "active") return;
    const event = { type: "worktree.applied", taskId, operationId, round: delivery.round, branch: task.branchName,
      changedFiles: delivery.result.changedFiles, strategy: delivery.strategy, targetHead: delivery.target.head };
    db.setTaskWorktreeState(taskId, "applied");
    const seq = db.appendTaskEvent(taskId, event);
    const claim = db.db.prepare(`UPDATE worktree_applications SET receipt_seq = ?
      WHERE task_id = ? AND operation_id = ? AND receipt_seq IS NULL`).run(seq, taskId, operationId);
    if (!claim.changes) throw new Error("应用记录已改变，请刷新工作区");
    return { event, seq };
  })();
}

/** A manual workspace application is a different operation from committing the task branch. */
export function applyTaskWorktree(task: TaskRow, info: WorktreeInfo, strategy: MergeStrategy) {
  const taskId = task.id;
  if (db.db.prepare("SELECT 1 FROM worktree_applications WHERE task_id = ?").get(taskId)) {
    throw new Error("此前已有应用操作，请先核对本地分支和暂存区，未重复应用。");
  }
  const pinned = validatedApplication(task);
  const before = applicationTarget(info.repoRoot);
  if (before.dirty || before.mergeHead) throw new Error("本地工作区存在未完成的变更，请先核对。");
  const reviewed = reviewWorktree(info);
  const request = JSON.stringify({ taskId, strategy, before, reviewed });
  const id = createHash("sha256").update(request).digest("hex");
  db.db.prepare("INSERT INTO worktree_applications(task_id,operation_id,request) VALUES (?,?,?)").run(taskId, id, request);
  let result: WorktreeApplyResult;
  const clear = () => db.db.prepare("DELETE FROM worktree_applications WHERE operation_id = ? AND result IS NULL").run(id);
  try {
    result = applyWorktreeToWorkspace(info, `myagent(${task.id}): ${task.prompt.slice(0, 60)}`, strategy, { id, reviewed, before, pinned });
  } catch (err) {
    // Only a confirmed untouched target can be retried by a later explicit request.
    try { if (isDeepStrictEqual(applicationTarget(info.repoRoot), before)) clear(); } catch { /* retain uncertain operation */ }
    throw err;
  }
  if (!result.applied) {
    clear();
    return { result, receipt: undefined };
  }
  const delivery: Delivery = { result, strategy, target: applicationTarget(info.repoRoot), round: task.round };
  db.db.prepare("UPDATE worktree_applications SET result = ? WHERE operation_id = ?").run(JSON.stringify(delivery), id);
  return { result, receipt: record(taskId, id, delivery) };
}

/** Never stage, merge, rebase or reset on restart. Unverifiable applications remain blocked for review. */
export function prepareApplicationRecovery() {
  const rows = db.db.prepare(`SELECT task_id,operation_id,result FROM worktree_applications
    WHERE receipt_seq IS NULL`).all() as Array<{ task_id: string; operation_id: string; result: string | null }>;
  return rows.flatMap(row => {
    const task = db.getTask(row.task_id);
    if (!task || task.worktreeState !== "active") return [];
    try {
      if (row.result) {
        const delivery = JSON.parse(row.result) as Delivery;
        const target = applicationTarget(repoRootOf(task.workspacePath));
        if (task.round === delivery.round && isDeepStrictEqual(target, delivery.target)) {
          return [() => record(row.task_id, row.operation_id, delivery)];
        }
      }
    } catch { /* missing repository, dirty files or unreadable evidence */ }
    console.warn(`[Daemon] 任务 ${row.task_id} 应用结果待核对，未自动重试。`);
    return [];
  });
}
