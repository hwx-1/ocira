import type { GroupMessageMeta, GroupPlanContinuation, GroupSendResult } from "@myagent/protocol-sdk";
import { daemonDb as db, type GroupBoardTaskRow, type BotRow } from "../../db/sqlite.js";
import { continuation, type GroupPlan } from "../../group-plan/state.js";
import type { DaemonRuntime } from "./daemon-runtime.js";
import type { GroupDiscussion } from "./group-discussion.js";
import type { groupRoute } from "../../system/group-plan.js";

export type Services = Pick<DaemonRuntime, "discussion" | "board" | "dispatch" | "events">;
export type Turn = Parameters<GroupDiscussion["runGroupChatDiscussion"]>[0];
export type Route = ReturnType<typeof groupRoute>;
export type Revision = { plan: GroupPlan; verifyOnly: boolean; guidance?: { messageId: number; content: string } };
export type Grant = { owner: string; projectPath: string; sourceId: number; threadId: string; skillPrompt?: string };

export function scopeKey(groupId: string, threadId: string) {
  return `${groupId}::${threadId}`;
}

export function roster(groupId: string) {
  return db.listGroupMembers(groupId).flatMap(id => db.getBot(id) ?? []);
}
export function items(plan: GroupPlan) {
  return db.groupPlanSteps(plan);
}
export function describe(rows: GroupBoardTaskRow[], members: BotRow[]) {
  return rows.map(row => {
    const receipt = row.taskId ? db.groupStepReceipt(row.taskId) : undefined;
    const history = row.failureHistory ?? [];
    const currentCause = receipt?.diagnostic?.cause;
    const repeatedFailure = row.status === "failed" && (
      Boolean(currentCause && history.some(item => item.cause === currentCause)) ||
      (!currentCause && history.length > 0 && history.at(-1)?.error === row.error)
    );
    const attemptCount = history.length + (row.taskId ? 1 : 0);
    return {
      id: row.id, kind: row.planKind, title: row.title, bot: members.find(b => b.id === row.assigneeBotId)?.name,
      instruction: row.instruction.slice(0, 1200), status: row.status, taskId: row.taskId, dependencies: row.dependencyIds,
      receipt,
      ...(history.length > 0 && {
        attemptCount,
        repeatedFailure,
        previousFailures: history.slice(-3).map(item => ({
          attempt: item.attempt,
          cause: item.cause,
          summary: item.summary,
          toolCalls: item.toolCalls,
          fileWritesApplied: item.fileWritesApplied,
          rejectedApprovals: item.rejectedApprovals,
          governorStopReason: item.governorStopReason
        }))
      }),
      result: (row.output || row.error || "").slice(-1200)
    };
  });
}
export function post(services: Services, groupId: string, threadId: string, content: string, meta: Record<string, unknown> = {}) {
  const message = db.appendGroupMessage({ groupId, threadId, content, sender: "system", botId: null, kind: "text", taskId: null, meta });
  services.events.emit({ type: "group.message", groupId, threadId, message });
  return message.id;
}

export function batchNotice(services: Services, plan: GroupPlan, dispatched: GroupSendResult["dispatches"]) {
  if (dispatched.length) post(services, plan.groupId, plan.threadId, "总控派发 · " + dispatched.map(d => d.botName).join("、"), {
    taskSessionBatch: true, sourceMessageId: plan.sourceId, replyToId: plan.sourceId,
    mode: "task", prompt: plan.request, dispatches: dispatched
  });
}

const nextLabel: Record<GroupPlanContinuation, string> = {
  resume: "已暂停", retry: "执行失败，待重试", review: "待重新验收", inspect: "交付记录需核对",
  verify: "验收未通过，待复测", repair: "验收未通过，待修复和复测", plan: "验收未通过，待重新分工", decide: "等待你的决定"
};

/** A short progress query needs one answer from the board, with no model or new dispatch. */
export function progressSummary(plan: GroupPlan | undefined, rows: GroupBoardTaskRow[], members: BotRow[]): {
  content: string; progress?: GroupMessageMeta["planProgress"];
} {
  if (!rows.length) return { content: "当前任务板没有任务。" };
  const next = plan && continuation(plan);
  const state = next ? nextLabel[next] : plan?.state === "completed" ? "验收通过" : plan?.state === "reviewing" ? "验收中"
    : plan?.state === "cancelled" ? "已取消" : plan ? "执行中" : undefined;
  const names = new Map(members.map(bot => [bot.id, bot.name]));
  const steps = rows.map(row => {
    const botId = row.assigneeBotId ?? row.claimedByBotId ?? undefined;
    return { id: row.id, title: row.title, status: row.status, botId, botName: botId ? names.get(botId) ?? "成员" : "待认领" };
  });
  const delivered = steps.filter(step => step.status === "completed").length;
  const summary = [state, "已交付 " + delivered + "/" + steps.length].filter(Boolean).join(" · ");
  const active = steps.filter(step => ["running", "claimed", "pending_approval", "failed"].includes(step.status));
  const details = active.slice(0, 3).map(step => {
    const status = step.status === "failed" ? "失败" : step.status === "pending_approval" ? "待审批" : "执行中";
    return step.botName + "「" + step.title + "」" + status;
  });
  return { content: [summary, ...details].join(" · "), progress: { summary, steps } };
}
