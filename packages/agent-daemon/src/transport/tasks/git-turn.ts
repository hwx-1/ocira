import { parseGitConversationCommand } from "@myagent/protocol-sdk";
import { daemonDb, type TaskRoundExecution, type TaskRow } from "../../db/sqlite.js";
import { getTaskWorkspaceBinding } from "../../system/task-workspace-lifecycle.js";

type Invocation = Pick<TaskRoundExecution, "expertId" | "summonedBotId" | "skillIds" | "attachmentIds">;

/** Routing only. TaskPreparation authenticates the live desktop attempt again
 * before a command can reach the Git service. */
export function gitTaskCommand(prompt: string, turn: Invocation, task?: TaskRow) {
  if (turn.expertId || turn.summonedBotId || turn.skillIds?.length || turn.attachmentIds?.length ||
      task?.botId || task?.groupId || task?.workerId || task?.parentTaskId || task?.untrustedEvent) return;
  return parseGitConversationCommand(prompt);
}

/** A project Git command never creates a clean replacement checkout. Preserve
 * the isolation choice so a later development turn can materialize it normally. */
export function deferredGitCheckout(task: TaskRow) {
  if (task.isolation !== "worktree" || task.worktreePath || task.worktreeState || task.branchName || task.baseRef) return false;
  const binding = getTaskWorkspaceBinding(daemonDb.db, task.id);
  return binding?.state === "pending" && !binding.worktreePath && !binding.branch && !binding.baseRef;
}
