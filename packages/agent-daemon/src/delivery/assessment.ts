import type { FileDelivery } from "@myagent/protocol-sdk";
import { daemonDb as db, type TaskRow } from "../db/sqlite.js";
import type { WorktreeInfo } from "../sandbox/git-worktree.js";
import { checkDeliveryTree } from "../sandbox/worktree-transaction.js";
import { executionRequest } from "../system/group-requests.js";
import { appliedVersions, evaluateFiles, type FileBaseline } from "./evidence.js";
import { fileOperations } from "./operations.js";

function currentScope(task: TaskRow, attemptId: string) {
  if (!task.groupId) return true;
  if (!db.groupAttemptCurrent(task.id, attemptId)) return false;
  const round = db.getTaskRound(task.id, task.round);
  if (!round?.groupRequestId) return !db.groupRequestForTask(task.id);
  try {
    const request = executionRequest(task, round.desktopOwner ?? "");
    return request?.kind === "handoff";
  } catch { return false; }
}

/** Inspect once per attempt. Only compact counts and a reason enter the receipt.
 * File names and content versions stay local to the verification of the candidate Git tree. */
export function assessAttemptFiles(task: TaskRow, attemptId: string, baseline?: FileBaseline, expected?: string[]) {
  const operations = fileOperations(attemptId);
  const versions = baseline?.exact ? appliedVersions(operations, baseline) : undefined;
  let result = evaluateFiles(operations, baseline, expected, versions);
  if (result?.outcome === "satisfied" && !currentScope(task, attemptId)) {
    result = { ...result, outcome: result.applied ? "partial" : "blocked", reason: "permission_changed" };
  }

  function verifyTree(info: WorktreeInfo, tree: string): FileDelivery | undefined {
    if (!result || !baseline?.outputs.length) return;
    const { missing, outside } = checkDeliveryTree(info, tree, baseline.outputs, versions);
    if (!missing && !outside) return;
    return { ...result, missing, reason: outside ? "out_of_scope" : "missing_output",
      outcome: missing < baseline.outputs.length ? "partial" : "failed" };
  }
  return { result, verifyTree };
}
