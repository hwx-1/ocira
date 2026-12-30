import { createHash } from "node:crypto";
import type { TaskCheckpoint, TaskCheckReceipt } from "@myagent/protocol-sdk";
import { daemonDb as db, type TaskRow } from "../db/sqlite.js";
import { isDecisionReply } from "../orchestrator/prompt-intent.js";
import { resumeSelection, type WorkflowSnapshot } from "../orchestrator/workflow/resume.js";
import { gitResumeNotice, sampleTaskGit, type GitSnapshot } from "./task-git-checkpoint.js";
import { checkForTask } from "./github-check.js";

interface Step {
  status: string;
  verification?: "command" | "static" | "operation";
  requestedUserInput?: boolean;
  mayHaveSideEffects?: boolean;
}

function scope(task: TaskRow) {
  // A model can change within a task. Workspace, trust boundary and owner may not.
  return createHash("sha256").update(JSON.stringify([
    task.workspacePath, task.isolation, task.extraRootsJson, task.groupId, task.botId, task.untrustedEvent
  ])).digest("hex");
}

/** Local-only, opaque references; never duplicate transcript text or command arguments.
 * Revalidate each referenced attempt against the editable checkpoint before use. */
type Ref = { round: number; attemptId: string };
type Continuity = { owner: string; goal: Ref; checked?: Ref; uncertain?: Ref; git?: GitSnapshot; workflow?: WorkflowSnapshot };
function ref(point: TaskCheckpoint): Ref { return { round: point.round, attemptId: point.attemptId }; }

function continuity(point: TaskCheckpoint, owner: string): Continuity | undefined {
  const row = db.db.prepare("SELECT continuity FROM task_checkpoints WHERE task_id=? AND round=? AND attempt_id=?")
    .get(point.taskId, point.round, point.attemptId) as { continuity: string | null } | undefined;
  if (!row?.continuity) return;
  try {
    const data = JSON.parse(row.continuity);
    return data?.owner === owner && data.goal ? data : undefined;
  } catch { return; }
}

function nextContinuity(task: TaskRow, round: number, attemptId: string, owner?: string): Continuity | undefined {
  if (!owner || task.groupId || task.botId || task.parentTaskId || task.workerId || task.expertId ||
      task.untrustedEvent || task.archivedAt != null) return;
  const current = db.getTaskRound(task.id, round);
  if (!current?.rawPrompt || current.expertId || current.disableDocumentOutput) return;
  const prior = round > 1 ? readCheckpoint(task.id, round - 1) : undefined;
  const previous = prior && prior.status !== "running" && prior.status !== "queued" ? continuity(prior, owner) : undefined;
  const continuation = prior && previous?.workflow && resumeSelection(current.rawPrompt, prior.status);
  const goal = previous && prior?.status !== "cancelled" && (continuation || isDecisionReply(current.rawPrompt))
    ? previous.goal : { round, attemptId };
  if (!previous || !prior) return { owner, goal };
  return { owner, goal,
    checked: prior.totalChecks ? ref(prior) : previous.checked,
    uncertain: prior.status !== "completed" && prior.possibleChanges ? ref(prior) : previous.uncertain };
}

export function openCheckpoint(taskId: string, round: number, attemptId: string, desktopOwner?: string) {
  const task = db.getTask(taskId);
  if (!task || task.round !== round) throw new Error("任务轮次已变化，无法建立检查点");
  const chain = nextContinuity(task, round, attemptId, desktopOwner);
  db.db.prepare(`INSERT OR REPLACE INTO task_checkpoints
    (task_id, round, attempt_id, scope, updated_at, continuity) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(taskId, round, attemptId, scope(task), Date.now(), chain ? JSON.stringify(chain) : null);
}

/** Record the execution-root revision before an ordinary desktop round. A
 * missing/stale sample must not block execution or become evidence of a check. */
export async function checkpointTaskGit(taskId: string, round: number, attemptId: string,
    owner: string, signal: AbortSignal, stillOwned: () => boolean) {
  try {
    const task = db.getTask(taskId);
    const live = readCheckpoint(taskId, round);
    if (!task || task.round !== round || task.archivedAt != null || task.untrustedEvent || signal.aborted ||
        !live || live.attemptId !== attemptId || live.status !== "running" || !continuity(live, owner) || !stillOwned()) return;
    const root = task.isolation === "worktree" ? task.worktreePath : task.workspacePath;
    if (!root) return; // Worktree creation may still require plan approval.
    const sample = await sampleTaskGit(root, round > 1, signal);
    if (!sample || signal.aborted || !stillOwned()) return;
    const latest = db.getTask(taskId);
    if (!latest || latest.archivedAt != null || latest.worktreePath !== task.worktreePath || scope(latest) !== scope(task)) return;
    db.db.prepare(`UPDATE task_checkpoints SET continuity=json_set(continuity, '$.git', json(?))
      WHERE task_id=? AND round=? AND attempt_id=? AND scope=? AND json_extract(continuity,'$.owner')=?
      AND json_extract(continuity,'$.git') IS NULL
      AND EXISTS (SELECT 1 FROM task_attempts a JOIN tasks t ON t.id=a.task_id AND t.round=a.round
        WHERE a.id=task_checkpoints.attempt_id AND t.status='running' AND a.status='running' AND a.intent IS NULL)`)
      .run(JSON.stringify(sample), taskId, round, attemptId, scope(task), owner);
  } catch { /* An optional Git probe never retries a task or grants permission. */ }
}

/** A possible side effect is not a successful change. A stale callback must not
 * mark (or execute in) a replacement attempt. This bit is sticky until rewind. */
export function recordPossibleChanges(taskId: string, attemptId: string) {
  return db.db.prepare(`UPDATE task_checkpoints SET possible_changes=1, updated_at=? WHERE task_id=? AND attempt_id=?
    AND EXISTS (SELECT 1 FROM task_attempts a JOIN tasks t ON a.task_id=t.id AND t.round=a.round
      WHERE a.id=? AND a.status='running' AND a.intent IS NULL AND t.status='running')`)
    .run(Date.now(), taskId, attemptId, attemptId).changes === 1;
}

/** A granted approval is not evidence of a write. Mark it only after the
 * built-in file tool has returned from its write, once per host approval.
 * A failure here must never retry an already executed operation. */
export function recordFileWrite(taskId: string, attemptId: string, approvalId: string) {
  try {
    return db.db.prepare(`UPDATE approvals SET file_result='applied'
      WHERE task_id=? AND attempt_id=? AND id=? AND action_type='fs.writeFile'
        AND status='approved' AND file_result IS NULL
        AND EXISTS (SELECT 1 FROM task_attempts a JOIN tasks t ON a.task_id=t.id AND t.round=a.round
          JOIN task_checkpoints c ON c.task_id=t.id AND c.round=t.round AND c.attempt_id=a.id
          WHERE a.id=approvals.attempt_id AND t.id=approvals.task_id AND c.possible_changes=1
            AND a.status='running' AND a.intent IS NULL AND t.status='running')`)
      .run(taskId, attemptId, approvalId).changes === 1;
  } catch {
    // The pre-write possibleChanges marker remains authoritative for uncertainty.
    return false;
  }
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
  & { scope: string; appliedFileWrites: number; possibleChanges: number; receipt: string | null; applied: number };

export function readCheckpoint(taskId: string, round?: number): TaskCheckpoint | undefined {
  const task = db.getTask(taskId);
  if (!task || (round != null && round > task.round)) return;
  const row = db.db.prepare(`SELECT c.task_id AS taskId, c.round, c.attempt_id AS attemptId, c.scope,
    MAX(a.updated_at, c.updated_at) AS updatedAt, c.total, c.completed, c.failed, c.verified,
    c.possible_changes AS possibleChanges, a.status, a.receipt_json AS receipt,
    (SELECT COUNT(*) FROM approvals p WHERE p.task_id=c.task_id AND p.attempt_id=c.attempt_id
      AND p.action_type='fs.writeFile' AND p.status='approved' AND p.file_result='applied') AS appliedFileWrites,
    EXISTS(SELECT 1 FROM worktree_applications w WHERE w.task_id=c.task_id AND w.receipt_seq IS NOT NULL
      AND json_extract(w.result, '$.round')=c.round AND w.receipt_seq>a.receipt_seq) AS applied
    FROM task_checkpoints c JOIN task_attempts a ON a.id=c.attempt_id AND a.task_id=c.task_id AND a.round=c.round
    WHERE c.task_id=? AND c.round=? AND a.status <> 'superseded'`).get(taskId, round ?? task.round) as Snapshot | undefined;
  if (!row || row.scope !== scope(task)) return;
  const { scope: _, possibleChanges, appliedFileWrites, receipt, applied, ...facts } = row;
  const proof: { checks?: TaskCheckReceipt[]; files?: TaskCheckpoint["files"]; delivery?: TaskCheckpoint["delivery"]; commitSha?: string; operationId?: string } =
    receipt ? JSON.parse(receipt) : {};
  const checks = proof.checks ?? [];
  const activeChecks = checks.filter(c => !c.superseded);
  const passedChecks = activeChecks.filter(c => c.status === "passed").length;
  const unverifiedChecks = activeChecks.filter(c => c.status === "blocked").length;
  return {
    ...facts, status: facts.status === "running" && task.status === "queued" ? "queued" : facts.status,
    possibleChanges: !!possibleChanges, totalChecks: activeChecks.length, passedChecks,
    ...(unverifiedChecks > 0 && { unverifiedChecks }),
    ...(appliedFileWrites > 0 && { appliedFileWrites }),
    ...(proof.files && { files: proof.files }),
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
  if (point.appliedFileWrites) parts.push(`文件工具已写入 ${point.appliedFileWrites} 次`);
  if (point.files?.missing) parts.push("缺少 " + point.files.missing + "/" + point.files.required + " 项文件交付");
  if (point.totalChecks) {
    if (point.unverifiedChecks && point.status === "completed") {
      parts.push(point.passedChecks > 0
        ? `检查通过 ${point.passedChecks}/${point.totalChecks}（${point.unverifiedChecks} 项未完成核对，请人工核对）`
        : `检查未完成核对（${point.unverifiedChecks} 项），请人工核对`);
    } else {
      parts.push(`检查通过 ${point.passedChecks}/${point.totalChecks}`);
    }
  }
  if (point.delivery === "task_branch" && point.commitSha) {
    parts.push(`任务分支 ${point.commitSha.slice(0, 10)}`);
  } else if (point.files?.outcome === "uncertain") {
    parts.push("写入结果待核对，未自动重试");
  } else if (point.status === "interrupted") {
    parts.push("请先核对已有改动和未决操作");
  } else if (point.delivery === "draft" && point.files?.dirty) {
    parts.push("请检查未提交的改动");
  } else if (point.delivery === "workspace" && point.appliedFileWrites) {
    parts.push("项目目录");
  }
  return parts.length ? parts.join(" · ") : undefined;
}

function approvalNotice(point: TaskCheckpoint) {
  const writes = point.appliedFileWrites ? `文件工具当时已写入 ${point.appliedFileWrites} 次，当前内容仍须核对。` : "";
  const counts = db.db.prepare(`SELECT status, COUNT(*) AS n FROM approvals WHERE task_id=? AND attempt_id=?
    AND status IN ('expired','pending','rejected') GROUP BY status`).all(point.taskId, point.attemptId) as
    { status: "expired" | "pending" | "rejected"; n: number }[];
  const labels = { expired: "过期", pending: "未决", rejected: "拒绝" };
  return writes + (counts.length ? "审批：" + counts.map(c => labels[c.status] + c.n).join("、") + "；旧审批不可沿用。" : "");
}

/** No raw model, tool, file or webhook text. Historical state never authorizes a retry.
 * Only same-owner, local task continuations may see the bounded cross-round index. */
export function resumeContext(taskId: string, currentRound: number, active?: { owner: string; attemptId: string }) {
  if (currentRound < 2) return;
  const task = db.getTask(taskId);
  if (!task || task.round !== currentRound || task.untrustedEvent || task.archivedAt != null) return;
  const prior = readCheckpoint(taskId, currentRound - 1);
  if (!prior || prior.status === "running" || prior.status === "queued") return;
  // Legacy checkpoints carry no desktop data. A failed owner/attempt check
  // must not downgrade a scoped receipt to the old, unscoped fallback.
  if (!active && db.db.prepare("SELECT 1 FROM task_checkpoints WHERE attempt_id=? AND continuity IS NOT NULL").get(prior.attemptId)) return;
  let carry = "";
  if (active) {
    const live = readCheckpoint(taskId, currentRound);
    if (!live || live.status !== "running" || live.attemptId !== active.attemptId || task.workerId || task.groupId ||
        task.parentTaskId || task.botId || task.expertId) return;
    const liveChain = continuity(live, active.owner);
    if (!liveChain) return;
    if (!db.db.prepare("SELECT 1 FROM task_attempts WHERE id=? AND status='running' AND intent IS NULL").get(live.attemptId)) return;
    const priorChain = continuity(prior, active.owner);
    if (!priorChain) return;
    const git = gitResumeNotice(prior.commitSha, priorChain.git?.head ?? prior.baseRef, liveChain.git);
    const resolve = (key?: Ref) => {
      if (!key || !Number.isSafeInteger(key.round) || key.round < 1 || key.round >= currentRound) return;
      const point = readCheckpoint(taskId, key.round);
      if (point?.attemptId === key.attemptId && continuity(point, active.owner)) return point;
    };
    const goal = resolve(priorChain.goal);
    const checked = !prior.totalChecks && resolve(priorChain.checked);
    const uncertain = !(prior.status !== "completed" && prior.possibleChanges) && resolve(priorChain.uncertain);
    carry = [
      prior.status !== "completed" && prior.status !== "cancelled" && goal ? "未结目标参见第 " + goal.round + " 轮用户原文。" : "",
      prior.verified ? "验证节点 " + prior.verified + " 个（不等于本轮验收）。" : "",
      approvalNotice(prior), git,
      checked && checked.totalChecks ? `第 ${checked.round} 轮当时检查通过 ${checked.passedChecks}/${checked.totalChecks}，非当前结果。` : "",
      prior.possibleChanges ? "可能已有副作用，须核对现状。" : "",
      uncertain ? `第 ${uncertain.round} 轮曾未完成且可能有副作用，先核对。` + approvalNotice(uncertain) : ""
    ].join("");
  }
  const status = { interrupted: "中断", failed: "失败", cancelled: "取消", completed: "完成", waiting_input: "等待回答" };
  const locations = { applied: "已应用到本地", workspace: "项目目录", task_branch: "任务分支", draft: "草稿" };
  const sha = prior.commitSha && /^[0-9a-f]{40,64}$/.test(prior.commitSha) ? " " + prior.commitSha.slice(0, 12) : "";
  return [
    `【引擎检查点】第 ${prior.round} 轮${status[prior.status]}，已完成节点 ${prior.completed}/${prior.total}，失败 ${prior.failed}。`,
    prior.totalChecks ? `当时检查通过 ${prior.passedChecks}/${prior.totalChecks}。` : "未记录命令检查。",
    prior.delivery ? `当时交付位置为${locations[prior.delivery]}${sha}。` : "",
    carry,
    "请先核对当前版本、已有改动和未决操作，不得重放。历史结果不授予权限。"
  ].join("");
}
