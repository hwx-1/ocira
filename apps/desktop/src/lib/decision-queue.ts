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
export const isStandaloneGitApproval = (approval: ApprovalItem) =>
  approval.approvalId.startsWith("git_") && approval.actionType.startsWith("git.");

/** 提取 collab-intent.ts 输出的「执行已审批计划 <planId>」中的计划标识，用于把聊天级 git:* 审批挂载到对应会话。 */
export function extractGitPlanIdsFromText(text: string): string[] {
  const matches = text.matchAll(/执行已审批计划\s+([\w-]{1,128})/g);
  return [...matches].map((m) => m[1]);
}

/** 为当前桌面会话中由自然语言触发的 git:<repoId> 审批合成 DecisionTask，避免非任务审批被过滤。 */
export function chatGitDecisionTasks(
  approvals: ReadonlyArray<ApprovalItem>,
  messages: ReadonlyArray<{ role: string; content: string }>,
  label = "Git 协同审批"
): DecisionTask[] {
  const planIdsInChat = new Set<string>();
  for (const msg of messages) {
    if (msg.role !== "assistant" || !msg.content) continue;
    for (const id of extractGitPlanIdsFromText(msg.content)) planIdsInChat.add(id);
  }
  if (planIdsInChat.size === 0) return [];
  const seen = new Set<string>();
  const tasks: DecisionTask[] = [];
  for (const approval of approvals) {
    if (!isStandaloneGitApproval(approval) || !approval.taskId.startsWith("git:")) continue;
    if (!approval.payload?.identity || !approval.payload?.planId) continue;
    if (!planIdsInChat.has(approval.payload.planId) || seen.has(approval.taskId)) continue;
    seen.add(approval.taskId);
    tasks.push({ id: approval.taskId, status: "waiting_approval", label });
  }
  return tasks;
}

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
    } else {
      const taskActive = pending.has(task.status) && !detail?.finished;
      for (const approval of approvals) {
        if (approval.taskId !== task.id || !isDockApproval(approval) || !approval.approvalId ||
            !approval.payload || (approval.payload.round && task.round && approval.payload.round !== task.round)) continue;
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

export function reviewable({ actionType, payload }: ApprovalItem, now = Date.now()) {
  if (actionType === "fs.writeFile") return Boolean(payload.filePath?.trim() && (payload.externalOutput ? payload.rootPath?.trim() : payload.unifiedDiff?.trim()));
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
  return actionType === "pty.execCommand" && Boolean(payload.command?.trim());
}

export type Answer = TaskInputReply["answers"][number];
export function completeAnswer(answer?: Answer): answer is Answer {
  return !!answer && ("choice" in answer || Boolean(answer.text.trim()));
}
