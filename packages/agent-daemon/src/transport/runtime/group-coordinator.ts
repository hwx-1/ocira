import { isGroupSteering } from "@myagent/protocol-sdk";
import { daemonDb as db } from "../../db/sqlite.js";
import { decideContinuation } from "../../group-plan/continuation.js";
import { revisionAssignments } from "./group-review-assignments.js";
import { isLiveStep, isPendingStep } from "../../group-plan/schedule.js";
import { continuation, isTerminal, StaleGroupPlan } from "../../group-plan/state.js";
import { directedPlan, GroupAssignmentError } from "../../system/group-plan.js";
import { engineSettings } from "../../system/settings.js";
import { namedAgentOwner } from "../named-agent-runtime.js";
import { items, post, progressSummary, roster, scopeKey, type Grant, type Route, type Revision, type Services, type Turn } from "./group-plan-context.js";
import { GroupPlanRunner } from "./group-plan-runner.js";
import { requestAssignments } from "./group-planning.js";

const notices = {
  ended: "上个计划已结束。请描述新需求，避免重复执行已完成的工作。",
  executing: "计划正在执行。",
  reviewing: "正在验收。",
  denied: "计划仍暂停。请在本机启用自动派活并使用原总控。",
  inspect: "上次交付或验收记录不完整，请检查任务板。",
  decide: "还需明确上次验收中的选择，请直接说明决定。"
};

function formatSteerSummary(
  steered: readonly { botName: string }[],
  pendingCount: number,
  targetPendingNames?: readonly string[]
): string {
  const runningNames = steered.map(item => item.botName).join("、");
  if (steered.length > 0 && pendingCount > 0) {
    return `已中途同步新方向 · 已实时注入运行中的「${runningNames}」，并将同步到后续 ${pendingCount} 项待执行步骤。`;
  }
  if (steered.length > 0) {
    return `已向运行中的「${runningNames}」注入新指示。`;
  }
  if (targetPendingNames && targetPendingNames.length > 0) {
    return `已将补充要求同步到「${targetPendingNames.join("、")}」的待执行步骤（共 ${pendingCount} 项）。`;
  }
  if (pendingCount > 0) {
    return `已记录方向调整 · 将同步到后续 ${pendingCount} 项待执行步骤。`;
  }
  return "已记录方向调整 · 验收时将按新要求核对。";
}

/** Owns incoming turns and cancellation of superseded planning calls. The runner owns live execution. */
export class GroupCoordinator {
  private readonly pending = new Map<string, AbortController>();
  private readonly runner: GroupPlanRunner;

  constructor(private readonly services: Services) {
    this.runner = new GroupPlanRunner(services);
  }

  supersede(groupId: string, threadId?: string) {
    if (threadId) {
      const key = scopeKey(groupId, threadId);
      this.pending.get(key)?.abort(new Error("已有新指令，本轮不再派发。"));
      this.pending.delete(key);
      return;
    }
    const prefix = `${groupId}::`;
    for (const [key, ctrl] of [...this.pending.entries()]) {
      if (key.startsWith(prefix)) {
        ctrl.abort(new Error("已有新指令，本轮不再派发。"));
        this.pending.delete(key);
      }
    }
  }

  forget(groupId: string, threadId?: string) {
    this.supersede(groupId, threadId);
    this.runner.forget(groupId, threadId);
  }

  control(groupId: string, action: "pause" | "cancel", threadId?: string) {
    this.supersede(groupId, threadId);
    this.runner.control(groupId, action, threadId);
  }

  recover(groupId: string, localDesktop = false) { this.runner.recover(groupId, localDesktop); }
  pump(groupId: string, threadId?: string) { return this.runner.pump(groupId, threadId); }

  async handle(turn: Turn, route: Route) {
    const { groupId, replyToId: sourceId, userContent, executionOwner: owner, projectPath } = turn;
    const threadId = db.resolveGroupThreadId(groupId, turn.threadId);
    const key = scopeKey(groupId, threadId);
    const scopedTurn = { ...turn, threadId };
    const lead = route.lead!;
    const controller = new AbortController();
    if (!route.progress) this.pending.set(key, controller);
    const signal = controller.signal;
    const current = () => !signal.aborted && !!db.getGroup(groupId) && !!db.getGroupThread(groupId, threadId) &&
      !db.hasNewerGroupInstruction(groupId, sourceId, threadId);
    const plan = db.currentGroupPlan(groupId, threadId);
    const state = plan && !isTerminal(plan) ? plan : undefined;
    const members = roster(groupId);
    const enabled = engineSettings.get().execution.groupChatAutoDispatch;
    const localOwner = owner ?? turn.desktopOwner;
    const canSteer = !!localOwner && localOwner === namedAgentOwner();
    const execute = !route.consult && enabled && route.actionable && !!owner && owner === namedAgentOwner();
    const grant: Grant = { owner: owner ?? "", projectPath, sourceId, threadId, skillPrompt: turn.skillsPrompt };
    try {
      if (route.progress) {
        const rows = plan ? items(plan) : db.listGroupBoardTasks(groupId)
          .filter(row => !row.planThreadId || row.planThreadId === threadId).slice(-24);
        const { content, progress } = progressSummary(plan, rows, members);
        post(this.services, groupId, threadId, content, { intent: "progress", planProgress: progress });
        return;
      }
      let revision: Revision | undefined;
      if (plan && route.coord && route.actionable) {
        const decision = decideContinuation({
          plan, command: route.command, content: userContent, messageId: sourceId, owner, leadId: lead.id, authorized: execute,
          pending: plan.state === "paused" || isTerminal(plan) ? db.subsequentGroupRequests(plan, sourceId) : []
        });
        switch (decision.kind) {
          case "notice":
            post(this.services, groupId, threadId, notices[decision.reason]);
            return;
          case "resume":
            this.runner.resume(plan, grant);
            return;
          case "revise": {
            const rows = items(plan);
            if (!rows.length || !rows.every(db.validGroupDelivery)) {
              post(this.services, groupId, threadId, notices.inspect);
              return;
            }
            revision = { plan, guidance: decision.guidance, verifyOnly: decision.verifyOnly };
            const { work, notice } = revisionAssignments(plan, rows, members, route.candidateIds, decision.verifyOnly);
            if (work.length) {
              this.runner.publish(grant, groupId, lead, work, { ...revision, notice });
              return;
            }
            // A structured repair has fixed owners. A missing reference or restricted
            // candidate list must never widen it into a new planner-authored job.
            if (plan.lastReview?.directive?.action === "work") {
              post(this.services, groupId, threadId, notices.inspect);
              return;
            }
            break;
          }
          case "route": break;
        }
      }
      const planRunning = Boolean(state && (["executing", "reviewing"].includes(state.state) || items(state).some(isLiveStep)));
      if (planRunning && state && route.coord && !route.consult && isGroupSteering(route.command)) {
        if (!canSteer) {
          if (route.actionable) post(this.services, groupId, threadId, "已有进行中的总控计划，仅本机桌面端可中途调整方向。");
          return;
        }
        db.appendGroupPlanGuidance(state.sourceId, { messageId: sourceId, content: userContent });
        const steered = this.services.dispatch.steerRunningGroupTasks({
          groupId, threadId, content: userContent, desktopOwner: localOwner
        });
        const planRows = items(state);
        const pendingCount = planRows.filter(isPendingStep).length;
        const content = formatSteerSummary(steered, pendingCount);
        const meta = {
          planSteer: true,
          sourceMessageId: state.sourceId,
          steeredBots: steered.map(({ botId, botName, taskId }) => ({ botId, botName, taskId })),
          pendingStepsCount: pendingCount
        };
        if (state.state === "reviewing") this.runner.interruptReview(state, content, meta);
        else post(this.services, groupId, threadId, content, meta);
        return;
      }
      if (!route.coord && !route.consult && turn.targets.every(bot => bot.id !== lead.id)) {
        if (planRunning && state) {
          const targetIds = turn.targets.map(bot => bot.id);
          if (canSteer && isGroupSteering(route.command)) {
            const steered = this.services.dispatch.steerRunningGroupTasks({
              groupId, threadId, content: userContent, botIds: targetIds, addressedTo: turn.targets, desktopOwner: localOwner
            });
            const targetPending = items(state).filter(r => isPendingStep(r) && r.assigneeBotId && targetIds.includes(r.assigneeBotId));
            const pendingBotIds = [...new Set(targetPending.map(r => r.assigneeBotId!))];
            if (pendingBotIds.length > 0) {
              db.appendGroupPlanGuidance(state.sourceId, { messageId: sourceId, content: userContent, botIds: pendingBotIds });
            }
            if (steered.length > 0 || targetPending.length > 0) {
              const pendingBotNames = pendingBotIds.map(id => members.find(b => b.id === id)?.name ?? id);
              post(this.services, groupId, threadId, formatSteerSummary(steered, targetPending.length, pendingBotNames), {
                planSteer: true,
                sourceMessageId: state.sourceId,
                steeredBots: steered.map(({ botId, botName, taskId }) => ({ botId, botName, taskId })),
                pendingStepsCount: targetPending.length
              });
              return;
            }
          }
          const targetHasActiveStep = items(state).some(r =>
            !["completed", "failed", "cancelled"].includes(r.status) && r.assigneeBotId && targetIds.includes(r.assigneeBotId)
          );
          if (execute && targetHasActiveStep) {
            post(this.services, groupId, threadId, "已有总控计划，未重复派发。请核对任务板。");
            return;
          }
        } else {
          if (state?.state === "paused" && route.command.kind === "resume") {
            const targetIds = new Set(turn.targets.map(bot => bot.id));
            const resumeKind = continuation(state);
            const targetsPausedStep = items(state).some(
              row => row.assigneeBotId && targetIds.has(row.assigneeBotId) && (row.status === "failed" || isPendingStep(row))
            );
            if (targetsPausedStep && (resumeKind === "resume" || resumeKind === "retry")) {
              if (!execute || lead.id !== state.coordinatorId) {
                post(this.services, groupId, threadId, notices.denied);
                return;
              }
              this.runner.resume(state, grant);
              return;
            }
          }
          if (execute) {
            this.runner.publish(grant, groupId, lead, directedPlan(userContent, turn.targets));
            return;
          }
        }
      }

      const steps = await requestAssignments(this.services, scopedTurn, route, {
        execute, signal, current, state, revision
      });
      if (steps && current()) this.runner.publish(grant, groupId, lead, steps, revision);
    } catch (error) {
      if (current() && !(error instanceof StaleGroupPlan)) {
        post(this.services, groupId, threadId, error instanceof GroupAssignmentError
          ? error.message : "计划未通过校验，请核对成员、任务编号和前置依赖后重试。");
      }
    } finally {
      if (this.pending.get(key) === controller) this.pending.delete(key);
      this.runner.wake(groupId, threadId);
    }
  }
}
