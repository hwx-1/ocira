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

  function verifyTree(info: WorktreeInfo, tree: string): { files: FileDelivery; detail?: string } | undefined {
    if (!result || !baseline?.outputs.length) return;
    // Direct group conversations declare required files. Only handoffs and
    // planned steps restrict the complete set of paths in this commit.
    const strict = !!versions || !!(task.groupId && db.findGroupBoardTaskByTaskId(task.id)?.planSourceId);
    const { missing, outside, ignored } = checkDeliveryTree(info, tree, baseline.outputs, versions, strict);
    if (!missing && !outside) return;
    const files: FileDelivery = {
      ...result,
      missing,
      reason: outside ? "out_of_scope" : "missing_output",
      outcome: missing < baseline.outputs.length ? "partial" : "failed"
    };
    const detail = !outside && ignored.length
      ? `文件已写入工作树，但被项目 .gitignore 忽略（${ignored.join("、")}），无法提交到任务分支并通过交付检查。请调整 .gitignore 或将交付目标改到未被忽略的目录。`
      : undefined;
    return { files, detail };
  }
  return { result, verifyTree };
}
