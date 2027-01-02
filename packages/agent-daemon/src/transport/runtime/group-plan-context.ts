import type { GroupMessageMeta, GroupPlanContinuation, GroupSendResult } from "@myagent/protocol-sdk";
import { daemonDb as db, type GroupBoardTaskRow, type BotRow } from "../../db/sqlite.js";
import { continuation, type GroupPlan } from "../../group-plan/state.js";
import { consecutiveFailures } from "../../group-plan/review.js";
import { readOnlyAssignment } from "../../group-plan/step-scope.js";
import { issueCode } from "../../system/task-reliability.js";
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
/** Keep both the leading deliverable summary/table and trailing verification proof
 * when a step output exceeds the review excerpt budget, marking omission explicitly
 * so the coordinator never mistakes host truncation for missing worker evidence. */
export function excerptReviewResult(text: string, maxChars = 4000): string {
  if (text.length <= maxChars) return text;
  const marker = "\n…（中间内容因评审长度限制已省略，并非成员漏交）…\n";
  const half = Math.floor((maxChars - marker.length) / 2);
  return text.slice(0, half) + marker + text.slice(-half);
}

export function describe(rows: GroupBoardTaskRow[], members: BotRow[]) {
  return rows.map(row => {
    const proof = row.taskId ? db.groupStepReceipt(row.taskId) : undefined;
    const receipt = proof && { ...proof, snapshotJson: undefined };
    const history = row.failureHistory ?? [];
    const repeatedFailure = row.status === "failed" &&
      consecutiveFailures(history, receipt?.diagnostic, row.error) > 1;
    const attemptCount = (history.at(-1)?.attempt ?? history.length) + (row.taskId ? 1 : 0);
    return {
      id: row.id, kind: row.planKind, title: row.title, bot: members.find(b => b.id === row.assigneeBotId)?.name,
      instruction: row.instruction.slice(0, 1200), status: row.status, taskId: row.taskId, dependencies: row.dependencyIds,
      receipt: receipt?.diagnostic?.git ? { ...receipt, diagnostic: { ...receipt.diagnostic,
        git: { ...receipt.diagnostic.git, worktreePath: undefined } } } : receipt,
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
      result: excerptReviewResult(row.output || row.error || "")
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

/** Only fixed labels leave the executor. Never echo raw errors, commands or worker notes to the group. */
function incompleteReason(row: GroupBoardTaskRow) {
  const proof = row.taskId ? db.groupStepReceipt(row.taskId) : undefined;
  if (proof?.status === "interrupted" || /已中断|执行中断/u.test(row.error ?? "")) return "引擎中断，原工作区已保留";
  if (row.planKind === "edit" && !row.deliveryContract?.outputs.length && /新提交|文件变更/u.test(row.error ?? "")) {
    const correction = readOnlyAssignment(row.title, row.instruction);
    if (correction?.recovery === "environment") return "环境核验被当成了代码修改，未取得提交。继续时将按环境任务核验";
    if (correction) return "只读任务被当成了代码修改。继续时将按原要求核验，无需创建提交";
  }
  if (proof?.diagnostic?.cause === "governor_stopped") return "多次探索后仍未产生可交付的文件变更";
  return ({
    permission: "需要核对权限或审批", delivery: "没有取得所需文件或提交", verification: "验证缺少可核对的执行证据",
    environment: "运行环境未就绪", connection: "连接服务失败", check: "实际检查未通过", authorization: "服务拒绝认证或访问",
    background: "后台检查结果尚未确认", context: "模型上下文容量不足", model: "未取得可用的模型响应",
    other: "没有足够的执行记录确认原因", restart: "执行已中断"
  })[issueCode(row.error ?? proof?.summary ?? "")];
}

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
  const failed = rows.filter(row => row.status === "failed");
  const blocked = new Set(failed.map(row => row.id));
  for (let pass = 0; pass < rows.length; pass++) {
    const before = blocked.size;
    for (const row of rows) if (row.status === "waiting_dependency" && row.dependencyIds?.some(id => blocked.has(id))) blocked.add(row.id);
    if (before === blocked.size) break;
  }
  const held = blocked.size - failed.length;
  const detail = [
    ...failed.slice(0, 3).map(row => "「" + row.title + "」" + incompleteReason(row) + "。"),
    held ? held + " 项后续任务依赖上述步骤。" : "",
    plan?.pauseReason === "manual" ? "计划已手动暂停。" :
      plan?.pauseReason === "restart" ? "重启后尚未核对原执行授权。" : "",
    next === "resume" || next === "retry" ? "核对后可在本机发送「继续」，已交付的步骤不会重做。" : ""
  ].filter(Boolean).join("\n");
  return { content: [[summary, ...details].join(" · "), failed.length ? detail : ""].filter(Boolean).join("\n"),
    progress: { summary, steps, ...(detail && { detail }) } };
}
