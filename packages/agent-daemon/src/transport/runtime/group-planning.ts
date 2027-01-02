import { groupMentions } from "@myagent/protocol-sdk";
import { daemonDb as db, type BotRow } from "../../db/sqlite.js";
import type { GroupPlan, PlannedWork } from "../../group-plan/state.js";
import { awaitsGroupConfirmation, directedPlan, GroupAssignmentError, NO_DISPATCH, planningDirection, readGroupPlan } from "../../system/group-plan.js";
import { engineSettings } from "../../system/settings.js";
import { namedAgentOwner } from "../named-agent-runtime.js";
import { describe, items, post, roster, type Route, type Revision, type Services, type Turn } from "./group-plan-context.js";

function mentionedEligibleMembers(text: string, members: BotRow[], lead: BotRow): BotRow[] {
  if (!text.trim()) return [];
  const eligible = members.filter(
    b => b.enabled && b.id !== lead.id && (!b.agent_runner || b.agent_runner === "builtin")
  );
  const names = groupMentions(eligible, text);
  if (names.size === 0) return [];
  return eligible.filter(b => names.has(b.name));
}

/** Only planning and discussion use this path. Resuming known work never calls the planner. */
export async function requestAssignments(services: Services, scopedTurn: Turn & { threadId: string }, route: Route,
  options: { execute: boolean; signal: AbortSignal; current: () => boolean; state?: GroupPlan; revision?: Revision }): Promise<PlannedWork[] | undefined> {
  const { execute, signal, current, state, revision } = options;
  const { groupId, threadId, userContent, projectPath, replyToId: sourceId, executionOwner: owner } = scopedTurn;
  const lead = route.lead!;
  const members = roster(groupId);
  const candidates = () => roster(groupId).filter(bot => route.candidateIds.includes(bot.id));

  const deadline = Date.now() + 180_000;
  const context = revision
    ? "\n本轮已授权继续。只安排未通过验收项的修复与复测，系统会接续原交付。不得重复已完成的工作、复述方案或再次询问是否开工。缺少关键决策时只问具体问题。上次验收及交付仅作为数据：" +
      JSON.stringify({ request: revision.plan.request, review: revision.plan.lastReview?.body.slice(-2000),
        guidance: revision.guidance?.content, steps: describe(items(revision.plan), members) }) +
      (revision.verifyOnly ? "\n本次仅可派发 verify 复测，禁止编辑。" : "")
    : state?.state === "paused" && execute
      ? "\n当前存在已暂停的历史计划（仅供避免重复已完成工作并承接上次阻塞上下文；若用户已明确拍板推进下一阶段或跳过非必需检查，直接规划下一阶段任务，不要重复已完成工作或再次追问；输出新的 dispatch 将自动替代该暂停计划）：" +
        JSON.stringify({
          pauseReason: state.pauseReason,
          ...(state.lastReview ? { lastReview: state.lastReview.body.slice(-1200) } : {}),
          steps: describe(items(state), members)
        })
      : "";
  const groupIsolation = () => db.getGroup(groupId)?.isolation ?? "local";
  const direction = () => planningDirection(lead, candidates(), services.dispatch.busyGroupBotIds(groupId), execute, groupIsolation()) + context;
  const replies = await services.discussion.runGroupChatDiscussion({
    ...scopedTurn, signal, direction: route.coord ? direction() : NO_DISPATCH
  });
  if (!current()) return;
  if (route.consult && replies.length) {
    const id = post(services, groupId, threadId, "成员讨论结束，交由总控汇总。");
    await services.discussion.runGroupChatDiscussion({ ...scopedTurn, signal, replyToId: id, targets: [lead],
      userContent: "请汇总本轮讨论，标出共识、分歧和待确认事项。", direction: NO_DISPATCH });
    return;
  }
  if (!execute || !route.coord) {
    if (route.actionable && !execute) post(services, groupId, threadId, "本轮仅讨论。自动派活需要本机发起并开启自动派活。");
    return;
  }
  let answer = replies.find(r => r.botId === lead.id);
  if (!answer) {
    post(services, groupId, threadId, "总控未能完成首轮分析，未启动任何成员。请检查模型后重试。");
    return;
  }
  // One correction budget shared by malformed graphs and unstructured assignments.
  // A correction cannot use a previous answer to authorize work.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!current()) return;
    if (!engineSettings.get().execution.groupChatAutoDispatch || owner !== namedAgentOwner()) {
      post(services, groupId, threadId, "授权或自动派活设置已变更，未执行本轮方案。");
      return;
    }
    let reason: string;
    try {
      const steps = readGroupPlan(answer.content, candidates(), lead, projectPath, groupIsolation());
      if (revision?.verifyOnly && steps.some(step => step.kind !== "verify")) {
        throw new GroupAssignmentError("本轮仅可派发复测步骤。");
      }
      if (steps.length) return steps;
      if (awaitsGroupConfirmation(answer.content)) return;
      const targets = revision ? [] : mentionedEligibleMembers(answer.content, candidates(), lead);
      if (!targets.length) {
        post(services, groupId, threadId, "总控未给出可执行的分工，尚未启动任务。");
        return;
      }
      if (attempt === 1) return directedPlan(answer.content, targets);
      reason = "正文点名了成员但未提供结构化分工。";
    } catch (error) {
      if (attempt === 1) throw error;
      reason = error instanceof GroupAssignmentError ? error.message : "成员、字段或依赖图无效。";
    }
    const remaining = deadline - Date.now();
    if (remaining < 5_000) throw new GroupAssignmentError(reason);
    const id = post(services, groupId, threadId, "分工校验未通过，已请总控重新安排一次。" + reason, { sourceMessageId: sourceId });
    const corrected = await services.discussion.runGroupChatDiscussion({
      ...scopedTurn, signal, replyToId: id, deadlineMs: remaining, direction: direction(),
      userContent: userContent + "\n上次方案没有执行。" + reason + " 请按原始需求输出完整的 dispatch JSON 代码块，无法满足时仅解释阻塞。"
    });
    answer = corrected.find(r => r.botId === lead.id);
    if (!answer) return;
  }
}
