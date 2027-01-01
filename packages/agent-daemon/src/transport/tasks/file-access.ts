import { randomUUID } from "node:crypto";
import { daemonDb } from "../../db/sqlite.js";
import { denialReason } from "../../delivery/decision.js";
import { openFileOperation, recordPreflightFailure } from "../../delivery/operations.js";
import { findGitIgnoredPaths } from "../../sandbox/worktree-transaction.js";
import type { ApprovalRequester, FileDecision, WorkspaceAuthority } from "../../sandbox/workspace-writer.js";
import { executionRequest } from "../../system/group-requests.js";
import { namedAgentOwner } from "../named-agent-runtime.js";
import { historySync } from "../../system/history-sync.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { ActiveTask } from "./task-state.js";

const revoked: FileDecision = { approved: false, blockedByPolicy: true, denialCode: "PERMISSIONS_CHANGED",
  feedback: "任务归属或授权已变化，写入未执行" };

/** The live authorization and the durable operation have separate lifetimes. */
export function fileAuthority(
  tasks: Pick<TaskRuntime, "approvals" | "state">,
  boundId: string,
  entry: ActiveTask | undefined,
  signal: AbortSignal | undefined,
  delegated: boolean,
  external: () => boolean,
  onWritten?: WorkspaceAuthority["onWritten"]
): WorkspaceAuthority {
  const approve: ApprovalRequester = async (req, newTextBytes) => {
    const { taskId, payload } = req;
    if (taskId !== boundId) return revoked;
    const approvalId = "app_" + randomUUID();
    if (payload.externalOutput) {
      if (!external()) return revoked;
      return tasks.approvals.requestApproval({ ...req, approvalId }, signal, "file");
    }
    const initial = daemonDb.getTask(taskId);
    if (!entry || !initial || !payload.rootPath || !signal || signal.aborted ||
        tasks.state.activeTasks.get(taskId) !== entry) return revoked;
    const trusted = tasks.approvals.isTrustedLocalWorkspaceAttempt(initial, signal, true);
    const operation = openFileOperation(taskId, entry.attemptId, approvalId, payload.rootPath, payload.policyPath);
    let request;
    try {
      request = executionRequest(initial, namedAgentOwner());
      if (initial.groupId && !daemonDb.groupAttemptCurrent(taskId, entry.attemptId)) throw new Error("群成员已变化");
    } catch {
      operation.resolve("permission_changed");
      return revoked;
    }
    if (request && (delegated || request.kind !== "handoff" || !trusted ||
        !entry.fileBaseline?.exact || entry.fileBaseline.root !== payload.rootPath ||
        !request.contract.outputs.includes(payload.policyPath.replaceAll("\\", "/")))) {
      operation.resolve("out_of_scope");
      return revoked;
    }
    const decision = await tasks.approvals.requestApproval({ ...req, approvalId }, signal, "file", undefined,
      delegated ? undefined : newTextBytes);
    if (!decision.approved) {
      operation.resolve(decision.blockedByPolicy ? denialReason(decision.denialCode) : "user_rejected");
      return decision;
    }
    if (!operation.resolve()) return revoked;

    return {
      ...decision,
      beforeWrite(version) {
        const current = daemonDb.getTask(taskId);
        if (!current || signal.aborted || entry.controller.signal.aborted || tasks.state.activeTasks.get(taskId) !== entry ||
            current.round !== initial.round || current.worktreePath !== initial.worktreePath ||
            current.workspacePath !== initial.workspacePath || current.botId !== initial.botId ||
            current.groupId !== initial.groupId || current.workerId !== initial.workerId ||
            (request && daemonDb.groupRequestForTask(taskId)?.mailId !== request.mailId) ||
            (trusted && (!tasks.approvals.isTrustedLocalWorkspaceAttempt(current, signal, true) ||
              !historySync.canUseTask(current.id, current.createdAt)))) return false;
        const access = tasks.approvals.fileAccess(current, signal, payload.policyPath);
        const permitted = access === "allowed" || (access === "approval" && (decision.humanReviewed || decision.reviewedNewFile));
        return !!permitted && operation.begin(version);
      },
      onBlocked: operation.reject,
      onApplied: operation.applied
    };
  };
  return {
    approve,
    access: () => tasks.approvals.fileAccess(daemonDb.getTask(boundId), signal),
    preflightFailure(root, target, reason) {
      if (entry && tasks.state.activeTasks.get(boundId) === entry && !signal?.aborted) {
        recordPreflightFailure(boundId, entry.attemptId, root, target, reason);
      }
    },
    isGitIgnored(root, policyPath) {
      const task = daemonDb.getTask(boundId);
      if (task?.isolation !== "worktree") return false;
      return findGitIgnoredPaths(root, [policyPath]).length > 0;
    },
    onWritten
  };
}
