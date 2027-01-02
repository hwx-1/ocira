import type { TaskInput, TaskInputReply } from "@myagent/protocol-sdk";
import type { ApprovalItem, TaskDetail } from "./workspace-types";

export type DecisionTask = { id: string; status: string; round?: number; label?: string; gitApprovalIds?: string[] };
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
  "mcp.tool",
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
export const isStandaloneGitApproval = (approval: ApprovalItem) =>
  approval.approvalId.startsWith("git_") && approval.actionType.startsWith("git.");

/** 兼容没有 chatSessionId 的旧版引擎。 */
export function extractGitPlanIdsFromText(text: string): string[] {
  const matches = text.matchAll(/执行已审批计划\s+([\w-]{1,128})/g);
  return [...matches].map((m) => m[1]);
}

/** 相同仓库的多个对话共用 git:<repoId>。只挂载本会话的审批，旧版引擎才从回复中提取计划号。 */
export function chatGitDecisionTasks(
  approvals: ReadonlyArray<ApprovalItem>,
  messages: ReadonlyArray<{ role: string; content: string }>,
  label = "Git 协同审批",
  sessionId?: string | null
): DecisionTask[] {
  let legacyPlans: Set<string> | undefined;
  const byRepo = new Map<string, string[]>();
  for (const approval of approvals) {
    if (!isStandaloneGitApproval(approval) || !approval.taskId.startsWith("git:")) continue;
    if (!approval.payload?.identity || !approval.payload?.planId) continue;
    if (approval.payload.chatSessionId) {
      if (approval.payload.chatSessionId !== sessionId) continue;
    } else {
      legacyPlans ??= new Set(messages.flatMap(msg =>
        msg.role === "assistant" && msg.content ? extractGitPlanIdsFromText(msg.content) : []));
      if (!legacyPlans.has(approval.payload.planId)) continue;
    }
    const ids = byRepo.get(approval.taskId) ?? [];
    ids.push(approval.approvalId);
    byRepo.set(approval.taskId, ids);
  }
  return [...byRepo].map(([id, gitApprovalIds]) => ({ id, status: "waiting_approval", label, gitApprovalIds }));
}

export const canGrantConversation = (approval: ApprovalItem) =>
  approval.canAlwaysAllow === true && !approval.payload.externalOutput && !approval.payload.escalated &&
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
    } else {
      const taskActive = pending.has(task.status) && !detail?.finished;
      for (const approval of approvals) {
        if (approval.taskId !== task.id || !isDockApproval(approval) || !approval.approvalId ||
            !approval.payload || (approval.payload.round && task.round && approval.payload.round !== task.round)) continue;
        if (task.gitApprovalIds && !task.gitApprovalIds.includes(approval.approvalId)) continue;
        // 自然语言触发的 git_* 审批在任务轮次完成后仍有效（task-preparation.ts 返回 completed 且由 daemon 独立校验有效期）
        if (!taskActive && !isStandaloneGitApproval(approval)) continue;
        const recorded = detail?.items.find(it => it.kind === "approval" && it.approval.approvalId === approval.approvalId);
        if (recorded?.kind === "approval" && (recorded.resolved || recorded.expired)) continue;
        result.push({ kind: "approval", key: task.id + ":approval:" + approval.approvalId, task,
          round: approval.payload.round ?? task.round ?? detail?.computerRound ?? 1, approval });
      }
    }
  }
  return result;
}

export function reviewable({ actionType, payload, summary }: ApprovalItem, now = Date.now()) {
  if (actionType === "fs.writeFile") return Boolean(payload.filePath?.trim() && (payload.externalOutput ? payload.rootPath?.trim() : payload.unifiedDiff?.trim()));
  if (actionType === "mcp.tool") {
    return Boolean(
      summary?.trim() &&
      (payload.command?.trim() || payload.toolName?.trim() || payload.serverName?.trim() || payload.args !== undefined)
    );
  }
  if (actionType === "plan.review") return Boolean(payload.plan?.nodes?.length && payload.plan.goalSummary?.trim());
  if (actionType === "terminal.complete") {
    const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
    return Boolean(payload.workerId && payload.branch && payload.round && payload.instructionId &&
      hash.test(payload.parent ?? "") && hash.test(payload.tree ?? ""));
  }
  if (actionType.startsWith("git.")) {
    // 后端 GitCollabRpc 对 discard 类动作返回 UNSUPPORTED_BY_SOURCE，不允许呈现出可批准入口
    if (actionType === "git.discard" || actionType === "git.discardPlan" || payload.action === "discard") return false;
    const expiresAt = payload.expiresAt ?? payload.gitPlan?.expiresAt;
    const expired = Boolean(expiresAt !== undefined && now >= expiresAt);
    if (payload.stale || expired) return false;
    return Boolean(
      payload.planId ||
      payload.planFingerprint ||
      payload.gitPlan ||
      payload.details?.length ||
      payload.targets?.length ||
      payload.clarification
    );
  }
  return actionType === "pty.execCommand" && Boolean(payload.command?.trim() && (!payload.escalated || payload.justification?.trim()));
}

export type Answer = TaskInputReply["answers"][number];
export function completeAnswer(answer?: Answer): answer is Answer {
  return !!answer && ("choice" in answer || Boolean(answer.text.trim()));
}
