import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { daemonDb as db, type GroupBoardTaskRow } from "../../db/sqlite.js";
import type { GroupPlan } from "../../group-plan/state.js";
import { deliverySnapshot, observeWorktreeDirty } from "../../sandbox/worktree-transaction.js";
import { engineSettings } from "../../system/settings.js";
import { items, roster, type Grant } from "./group-plan-context.js";

/** Bind a one-time startup check to a locally authorized dispatch. Never
 * serialize permissions, credentials, a skill prompt or a model response.
 * Any change of principal, workspace, assignment or policy fails closed. */
export function restartScope(plan: GroupPlan, grant: Grant): string | undefined {
  if (!grant.owner || grant.skillPrompt?.trim() || grant.threadId !== plan.threadId) return;
  const group = db.getGroup(plan.groupId);
  if (!group || !group.project_path || group.project_path !== grant.projectPath) return;
  const dir = statSync(grant.projectPath, { throwIfNoEntry: false });
  if (!dir?.isDirectory()) return;
  const members = roster(plan.groupId).sort((a, b) => a.id.localeCompare(b.id));
  const steps = items(plan).map(({ id, assigneeBotId, title, instruction, dependencyIds, planKind, deliveryContract }) =>
    ({ id, assigneeBotId, title, instruction, dependencyIds, planKind, deliveryContract })).sort((a, b) => a.id.localeCompare(b.id));
  const { approval, sandbox, execution } = engineSettings.get();
  return createHash("sha256").update(JSON.stringify([
    "desktop-group-v1", grant.owner, group.id, group.created_at, group.project_path, dir.dev, dir.ino,
    group.isolation, group.project_paths_json, group.group_soul, plan.threadId, plan.sourceId,
    plan.coordinatorId, plan.request, plan.guidance, members, steps, approval, sandbox, execution.groupChatAutoDispatch
  ])).digest("hex");
}

/** A fresh attempt may replace an interrupted pure inspection once. Unknown
 * commands, approvals, drafts, stale worktrees and extra rounds are preserved. */
export function retryableInterruption(row: GroupBoardTaskRow, plan: GroupPlan, grant: Grant) {
  if (row.status !== "failed" || !row.taskId || row.failureHistory?.length ||
    db.groupStepReceipt(row.taskId)?.status !== "interrupted") return false;
  const task = db.getTask(row.taskId);
  if (!task || task.status !== "interrupted" || task.round !== 1 || task.groupId !== plan.groupId ||
    task.groupThreadId !== plan.threadId || task.workspacePath !== grant.projectPath ||
    task.botId !== row.assigneeBotId || task.untrustedEvent || task.requirePlanApproval || task.archivedAt ||
    task.worktreeState !== "active" || !task.worktreePath || !task.branchName || !task.baseRef) return false;
  const execution = db.getTaskRound(row.taskId, task.round);
  if (execution?.desktopOwner !== grant.owner || execution.groupBeforeMessageId !== plan.sourceId ||
    execution.groupStepKind !== row.planKind || execution.attachmentIds?.length || execution.skillIds?.length) return false;
  const id = row.taskId;
  if (db.db.prepare("SELECT 1 FROM approvals WHERE task_id=? LIMIT 1").get(id)) return false;
  const tools = db.db.prepare("SELECT DISTINCT tool_name FROM tool_calls WHERE task_id=?").all(id) as { tool_name: string }[];
  if (tools.some(tool => !/^(?:fs\.(?:readFiles?|listDir|listRoots|searchCode)|git\.(?:status|diff|fileDiff)|workflow\.readHandoff|group\.readSource)$/u.test(tool.tool_name))) return false;
  // External CLI runners do not necessarily log their tools. With no observed
  // builtin read, we may only restart a task which never began execution.
  if (!tools.length && db.db.prepare("SELECT 1 FROM task_events WHERE task_id=? AND json_extract(event_json,'$.type')='dag.node_update' LIMIT 1").get(id)) return false;
  const info = { worktreePath: task.worktreePath, branch: task.branchName, baseRef: task.baseRef, repoRoot: task.workspacePath };
  try {
    const recorded = JSON.parse(db.groupStepReceipt(id)?.snapshotJson ?? "null");
    const now = deliverySnapshot(info.worktreePath, info.baseRef);
    return recorded?.dirty === false && recorded.actualBranch === info.branch && recorded.headSha === info.baseRef &&
      recorded.treeSha === now.treeSha && recorded.baseTree === now.baseTree && now.headSha === info.baseRef &&
      now.actualBranch === info.branch && observeWorktreeDirty(info) === false;
  } catch {
    return false;
  }
}
