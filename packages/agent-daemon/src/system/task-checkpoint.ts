import { createHash } from "node:crypto";
import type { TaskCheckpoint, TaskCheckReceipt } from "@myagent/protocol-sdk";
import { daemonDb as db, type TaskRow } from "../db/sqlite.js";
import { checkForTask } from "./github-check.js";

interface Step {
  status: string;
  verification?: "command" | "static";
  requestedUserInput?: boolean;
  mayHaveSideEffects?: boolean;
}

function scope(task: TaskRow) {
  // A model can change within a task. Workspace, trust boundary and owner may not.
  return createHash("sha256").update(JSON.stringify([
    task.workspacePath, task.isolation, task.extraRootsJson, task.groupId, task.botId, task.untrustedEvent
  ])).digest("hex");
}

export function openCheckpoint(taskId: string, round: number, attemptId: string) {
  const task = db.getTask(taskId);
  if (!task || task.round !== round) throw new Error("任务轮次已变化，无法建立检查点");
  db.db.prepare(`INSERT OR REPLACE INTO task_checkpoints
    (task_id, round, attempt_id, scope, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .run(taskId, round, attemptId, scope(task), Date.now());
}

/** Replace the aggregate on each transition. Duplicate reports never increment a counter. */
export function recordNodeProgress(taskId: string, attemptId: string, nodes: Iterable<Step>) {
  let total = 0, completed = 0, failed = 0, verified = 0, effects = 0;
  for (const node of nodes) {
    total++;
    if (node.mayHaveSideEffects) effects = 1;
    if (node.status === "failed") failed++;
    if (node.status !== "completed" || node.requestedUserInput) continue;
    completed++;
    if (node.verification) verified++;
  }
  return db.db.prepare(`UPDATE task_checkpoints SET total=?, completed=?, failed=?, verified=?,
    possible_changes=MAX(possible_changes, ?), updated_at=? WHERE task_id=? AND attempt_id=?
    AND EXISTS (SELECT 1 FROM task_attempts a JOIN tasks t ON a.task_id=t.id AND t.round=a.round
      WHERE a.id=? AND a.status='running' AND a.intent IS NULL AND t.status='running')`)
    .run(total, completed, failed, verified, effects, Date.now(), taskId, attemptId, attemptId).changes === 1;
}

type Snapshot = Pick<TaskCheckpoint, "taskId" | "attemptId" | "round" | "updatedAt" | "total" | "completed" | "failed" | "verified" | "status">
  & { scope: string; possibleChanges: number; receipt: string | null; applied: number };

export function readCheckpoint(taskId: string, round?: number): TaskCheckpoint | undefined {
  const task = db.getTask(taskId);
  if (!task || (round != null && round > task.round)) return;
  const row = db.db.prepare(`SELECT c.task_id AS taskId, c.round, c.attempt_id AS attemptId, c.scope,
    MAX(a.updated_at, c.updated_at) AS updatedAt, c.total, c.completed, c.failed, c.verified,
    c.possible_changes AS possibleChanges, a.status, a.receipt_json AS receipt,
    EXISTS(SELECT 1 FROM worktree_applications w WHERE w.task_id=c.task_id AND w.receipt_seq IS NOT NULL
      AND json_extract(w.result, '$.round')=c.round AND w.receipt_seq>a.receipt_seq) AS applied
    FROM task_checkpoints c JOIN task_attempts a ON a.id=c.attempt_id AND a.task_id=c.task_id AND a.round=c.round
    WHERE c.task_id=? AND c.round=? AND a.status <> 'superseded'`).get(taskId, round ?? task.round) as Snapshot | undefined;
  if (!row || row.scope !== scope(task)) return;
  const { scope: _, possibleChanges, receipt, applied, ...facts } = row;
  const proof: { checks?: TaskCheckReceipt[]; delivery?: TaskCheckpoint["delivery"]; commitSha?: string; operationId?: string } =
    receipt ? JSON.parse(receipt) : {};
  const checks = proof.checks ?? [];
  return {
    ...facts, status: facts.status === "running" && task.status === "queued" ? "queued" : facts.status,
    possibleChanges: !!possibleChanges, totalChecks: checks.length, passedChecks: checks.filter(c => c.status === "passed").length,
    ...(task.botId && { ownerBotId: task.botId }),
    ...(task.untrustedEvent && { gitHubCheck: checkForTask(taskId) }),
    ...(task.baseRef && { baseRef: task.baseRef }),
    ...(proof.commitSha && { commitSha: proof.commitSha }),
    ...(proof.operationId && { operationId: proof.operationId }),
    ...(proof.delivery && { delivery: applied ? "applied" : proof.delivery })
  };
}

/** Concise plain text for clients without a full receipt inspector. */
export function receiptSummary(point?: TaskCheckpoint): string | undefined {
  if (!point) return;
  const parts: string[] = [];
  if (point.gitHubCheck) parts.push(`PR ${point.gitHubCheck.pullUrl} · ${point.gitHubCheck.headSha.slice(0, 10)}`);
  if (point.total > 1 || (point.status === "interrupted" && point.total)) parts.push(`步骤完成 ${point.completed}/${point.total}`);
  if (point.totalChecks) parts.push(`检查通过 ${point.passedChecks}/${point.totalChecks}`);
  if (point.delivery === "task_branch" && point.commitSha) {
    parts.push(`任务分支 ${point.commitSha.slice(0, 10)}`);
  } else if (point.status === "interrupted") {
    parts.push("请先核对已有改动和未决操作");
  } else if (point.delivery === "draft" && point.possibleChanges) {
    parts.push("请检查未提交的改动");
  } else if (point.delivery === "workspace" && point.possibleChanges) {
    parts.push("项目目录");
  }
  return parts.length ? parts.join(" · ") : undefined;
}

/** Only the immediately preceding round is eligible. No raw model, tool, file or webhook text. */
export function resumeContext(taskId: string, currentRound: number) {
  if (currentRound < 2) return;
  const task = db.getTask(taskId);
  if (!task || task.round !== currentRound || task.untrustedEvent) return;
  const prior = readCheckpoint(taskId, currentRound - 1);
  if (!prior || prior.status === "running" || prior.status === "queued") return;
  const status = { interrupted: "中断", failed: "失败", cancelled: "取消", completed: "完成", waiting_input: "等待回答" };
  const locations = { applied: "已应用到本地", workspace: "项目目录", task_branch: "任务分支", draft: "草稿" };
  const sha = prior.commitSha && /^[0-9a-f]{40,64}$/.test(prior.commitSha) ? " " + prior.commitSha.slice(0, 12) : "";
  return [
    `【引擎检查点】第 ${prior.round} 轮${status[prior.status]}，已完成节点 ${prior.completed}/${prior.total}，失败 ${prior.failed}。`,
    prior.totalChecks ? `当时检查通过 ${prior.passedChecks}/${prior.totalChecks}。` : "未记录命令检查。",
    prior.delivery ? `当时交付位置为${locations[prior.delivery]}${sha}。` : "",
    "请先核对当前版本、已有改动和未决操作，避免重复执行。历史结果不授予权限。"
  ].join("");
}
