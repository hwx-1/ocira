import type { TaskInput, TaskInputReply } from "@myagent/protocol-sdk";
import type { ApprovalItem, TaskDetail } from "./workspace-types";

export type DecisionTask = { id: string; status: string; round?: number; label?: string };
export type Decision = { key: string; task: DecisionTask; round: number } & (
  | { kind: "question"; input: TaskInput }
  | { kind: "approval"; approval: ApprovalItem }
);

const pending = new Set(["running", "awaiting_approval", "waiting_approval", "queued"]);
const supported = new Set([
  "fs.writeFile",
  "plan.review",
  "pty.execCommand",
  "terminal.complete",
  "git.commit",
  "git.merge",
  "git.push",
  "git.discard",
  "git.commitPlan",
  "git.mergePlan",
  "git.pushPlan",
  "git.discardPlan",
  "git.clarify"
]);
export const isDockApproval = (approval: ApprovalItem) => supported.has(approval.actionType);
export const canGrantConversation = (approval: ApprovalItem) =>
  approval.canAlwaysAllow === true && !approval.payload.externalOutput &&
  (approval.actionType === "fs.writeFile" || approval.actionType === "pty.execCommand");

/** Source of truth: live pending approvals, or an explicit waiting_input event for the visible task.
 * Never infer a question or authority from a message, a tool string or a replayed approval alone.
 * Computer control, remote sessions and plugin capabilities retain their specialized review paths. */
export function decisionQueue(tasks: DecisionTask[], details: Record<string, TaskDetail>, approvals: ApprovalItem[]): Decision[] {
  const result: Decision[] = [];
  const seen = new Set<string>();
  for (const task of tasks) {
    if (seen.has(task.id) || !task.id) continue;
    seen.add(task.id);
    const detail = details[task.id];
    const input = detail?.input;
    if (task.status === "waiting_input" && detail?.finished === "waiting_input" && input &&
        (!task.round || input.round === task.round)) {
      result.push({ kind: "question", key: task.id + ":ask:" + input.requestId, task, round: input.round, input });
    } else if (pending.has(task.status) && !detail?.finished) {
      for (const approval of approvals) {
        if (approval.taskId !== task.id || !isDockApproval(approval) || !approval.approvalId ||
            !approval.payload || (approval.payload.round && task.round && approval.payload.round !== task.round)) continue;
        const recorded = detail?.items.find(it => it.kind === "approval" && it.approval.approvalId === approval.approvalId);
        if (recorded?.kind === "approval" && (recorded.resolved || recorded.expired)) continue;
        result.push({ kind: "approval", key: task.id + ":approval:" + approval.approvalId, task,
          round: approval.payload.round ?? task.round ?? detail?.computerRound ?? 1, approval });
      }
    }
  }
  return result;
}

export function reviewable({ actionType, payload }: ApprovalItem) {
  if (actionType === "fs.writeFile") return Boolean(payload.filePath?.trim() && (payload.externalOutput ? payload.rootPath?.trim() : payload.unifiedDiff?.trim()));
  if (actionType === "plan.review") return Boolean(payload.plan?.nodes?.length && payload.plan.goalSummary?.trim());
  if (actionType === "terminal.complete") {
    const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
    return Boolean(payload.workerId && payload.branch && payload.round && payload.instructionId &&
      hash.test(payload.parent ?? "") && hash.test(payload.tree ?? ""));
  }
  if (actionType.startsWith("git.")) {
    const expired = Boolean(payload.expiresAt && Date.now() > payload.expiresAt);
    if (payload.stale || expired) return false;
    return Boolean(payload.planId || payload.planFingerprint || payload.gitPlan || payload.targets?.length || payload.clarification);
  }
  return actionType === "pty.execCommand" && Boolean(payload.command?.trim());
}

export type Answer = TaskInputReply["answers"][number];
export function completeAnswer(answer?: Answer): answer is Answer {
  return !!answer && ("choice" in answer || Boolean(answer.text.trim()));
}
