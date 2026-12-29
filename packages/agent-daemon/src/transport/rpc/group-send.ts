import { remoteGroupReceipt } from "../../system/remote-groups.js";
import { prepareGroupModels } from "../runtime/group-model.js";
import { groupRoute } from "../../system/group-plan.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { GroupChange, GroupShare, defaultGroupThreadId, groupMentions, isGroupDiscussionOnly, mentionsAll, routeGroupTargets, type GroupSendResult } from "@myagent/protocol-sdk";
import { publicGroupSource } from "../../system/group-handoff.js";
import { engineSettings } from "../../system/settings.js";
import { daemonDb, groupProjectPaths, type BotRow } from "../../db/sqlite.js";
import { requireSummonedSkillsPrompt } from "../../skills/local-skills.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import { modelPool } from "../../model-pool/gateway.js";
import { routeGroup, type RpcRoutes } from "./context.js";
import { MAX_BOARD_AUTO_DISPATCH_BOTS } from "../runtime/group-auto-dispatch.js";

export class GroupSendRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "autoDispatch" | "discussion" | "dispatch" | "events" | "skills">) {}

  // Includes routing and any automatic dispatch, not just the streaming interval.
  private readonly pending = new Set<number>();

  readonly routes: RpcRoutes = {
    "group.changeMessage": ({ params, clientOwner, reply }) => {
      const change = GroupChange.parse(params);
      const owner = clientOwner();
      if (!owner || !daemonDb.getGroup(change.groupId)) throw new Error("请在原桌面账号操作");
      if (this.pending.has(change.messageId)) throw new Error("Bot 正在回复或派发，请等待本轮结束");
      const messages = daemonDb.changeGroupMessage(change, owner);
      const threadId = messages[0]?.threadId;
      modelPool.clearContextSummaries();
      this.services.events.emit({ type: "group.messagesChanged", groupId: change.groupId, threadId, messages });
      reply({ groupId: change.groupId, threadId, messages });
    },
    ...routeGroup(["group.send", "group.share"], async ({ method, params, clientOwner, pairingId, remote, reply: respond }) => {
      const reply = (result: GroupSendResult) => respond(remote ? remoteGroupReceipt(result) : result);
      const share = method === "group.share";
      const groupId = String(params.groupId || "");
      const group = daemonDb.getGroup(groupId);
      if (!group) throw new Error("群聊不存在");
      if (share) {
        if (!clientOwner() || !groupProjectPaths(group).includes(String(params.projectPath || ""))) throw new Error("请在同一项目选择目标群");
        const input = GroupShare.parse(params);
        if (JSON.stringify(input.memberIds.sort()) !== JSON.stringify(daemonDb.listGroupMembers(groupId).sort())) {
          throw new Error("群成员已变化，请重新核对后再发送");
        }
        params = { groupId, content: input.content, mode: "chat", requestId: input.requestId };
      }
      const content = String(params.content || "").trim();
      if (!content) throw new Error("消息内容不能为空");
      const rawThreadId = !remote && !share && typeof params.threadId === "string" && params.threadId.trim()
        ? params.threadId.trim() : undefined;
      const threadId = daemonDb.resolveGroupThreadId(groupId, rawThreadId);
      let mode: "chat" | "task" | "board" = params.mode === "chat" ? "chat" : params.mode === "board" ? "board" : "task";
      const replyToId = typeof params.replyToId === "number" && Number.isSafeInteger(params.replyToId)
        ? params.replyToId : null;
      const skillIds = this.services.skills.parseSkillIds(params.skillIds);
      // 多选限制执行人。@所有人 开工仍由群总控先分工。
      const targetBotIds = params.targetBotIds === undefined ? undefined
        : z.array(z.string().min(1).max(128)).max(50).parse(params.targetBotIds);
      const rawId = params.requestId === undefined ? undefined
        : z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/).parse(params.requestId);
      // SQL uniqueness is (group, request). Bind remote retries to the authenticated pairing.
      const requestId = rawId && pairingId ? createHash("sha256").update(JSON.stringify([pairingId, rawId])).digest("hex") : rawId;
      const requestHash = requestId
        ? createHash("sha256")
          .update(JSON.stringify([
            mode, content, replyToId, skillIds, ...(share ? ["share"] : []),
            ...(targetBotIds && targetBotIds.length > 0 ? [targetBotIds] : []),
            ...(threadId !== defaultGroupThreadId(groupId) ? [threadId] : [])
          ]))
          .digest("hex")
        : undefined;
      if (requestId && requestHash) {
        const replay = daemonDb.replayGroupSend(groupId, requestId, requestHash);
        if (replay) {
          reply(replay);
          return;
        }
      }

      const replyTarget = replyToId
        ? publicGroupSource(groupId, replyToId, threadId) ?? null
        : null;
      if (replyToId !== null && !replyTarget) throw new Error("引用消息已不可用，请重新选择");
      const bots = daemonDb
        .listGroupMembers(groupId)
        .map((id) => daemonDb.getBot(id))
        .filter((b): b is BotRow => Boolean(b));
      if (bots.length === 0) throw new Error("群聊不存在可派发的成员，请先添加 Bot");
      const boardItems = mode === "board" ? daemonDb.listGroupBoardTasks(groupId) : undefined;
      if (boardItems && !boardItems.some(item => item.status === "open")) {
        throw new Error("没有待认领任务；请检查前置任务、审批或执行状态");
      }
      const requestedMode = mode;
      const command = !share && mode !== "board" && /^(?:[@＠][^\s，,:：]+[\s，,:：]+)?(暂停|停止|取消)(?:当前|总控)?计划[！!。]*$/.exec(content);
      const control = command ? (command[1] === "暂停" ? "pause" : "cancel") : undefined;
      if (control && !clientOwner()) throw new Error("仅本机桌面端可以控制群计划");
      if (control) mode = "chat";
      const route = !share && mode !== "board" && !control ? groupRoute(group, bots, content, mode, targetBotIds, replyTarget?.botId ?? undefined) : undefined;
      if (route) mode = route.mode;
      const targets = route?.targets ?? routeGroupTargets(bots, content, mode, {
        replyBotId: replyTarget?.botId ?? undefined,
        targetIds: targetBotIds,
        boardSlots: MAX_BOARD_AUTO_DISPATCH_BOTS,
        boardItems,
        claimingIds: boardItems ? this.services.autoDispatch.boardClaimingBotIds(groupId) : undefined,
        busyIds: boardItems ? this.services.dispatch.busyGroupBotIds(groupId) : undefined
      });
      if (!control && targets.length === 0) throw new Error(mode === "board"
        ? "任务已有成员在处理，或指定成员不在群内、已暂停或正在忙"
        : targetBotIds && targetBotIds.length > 0
          ? "所选成员不在群内或已暂停，请重新选择后重试"
          : "这条消息的 Bot 已暂停，请先启用");

      const runningIds = this.services.dispatch.runningGroupBotIds(groupId);
      const activePlan = daemonDb.currentGroupPlan(groupId, threadId);
      const planLive = Boolean(activePlan && ["executing", "reviewing"].includes(activePlan.state));
      const terminalStepStatuses = new Set(["completed", "failed", "cancelled"]);
      const livePlanSteps = planLive && activePlan
        ? daemonDb.listGroupBoardTasks(groupId).filter(step => step.planSourceId === activePlan.sourceId)
        : [];
      const hasUnfinishedPlanStep = (botId: string) =>
        livePlanSteps.some(step => step.assigneeBotId === botId && !terminalStepStatuses.has(step.status));
      const explicitAddress = Boolean(targetBotIds?.length || replyTarget?.botId || (!mentionsAll(content) && groupMentions(bots, content).size > 0));

      // 停留在「群内讨论」但明确发出开工/执行/操作意图时，自动切为「立即开工」(task) 直接派发到 worktree，
      // 避免成员仍在无终端/无写文件能力的讨论模式回复“本轮仅讨论”。
      // 保留安全与编排边界：远程、分享、关闭自动派活、总控编排/恢复、以及命中执行中计划未完结前置步骤时均不强切。
      const canAutoPromote = mode === "chat"
        && !share
        && !control
        && Boolean(route?.actionable)
        && !route?.coord
        && !route?.consult
        && !route?.resume
        && !route?.progress
        && !route?.hold
        && Boolean(clientOwner())
        && engineSettings.get().execution.groupChatAutoDispatch;
      const blockedByLivePlanStep = planLive && targets.some(bot => !runningIds.has(bot.id) && hasUnfinishedPlanStep(bot.id));
      const deferToRunningSteer = !route?.lead?.enabled && !explicitAddress && runningIds.size > 0;
      if (canAutoPromote && !blockedByLivePlanStep && !deferToRunningSteer) {
        mode = "task";
      }
      const autoSwitchedMode = (requestedMode === "chat" && mode === "task") || (requestedMode === "task" && mode === "chat")
        ? mode : undefined;

      // The manual fast path must not duplicate a worker or skip a lead's prerequisites.
      // Targets that are already running may receive live mid-run steering instead of being blocked.
      // Only unfinished steps in an actively executing/reviewing plan should block; completed/failed/cancelled
      // steps or paused plans must not trap idle members.
      if (mode === "task" && blockedByLivePlanStep) {
        throw new Error("所选成员已在当前计划中，请核对任务板，避免重复开工或跳过前置任务。");
      }
      const replyAuthor = replyTarget
        ? replyTarget.sender === "user"
          ? "用户"
          : bots.find((b) => b.id === replyTarget.botId)?.name ?? "系统"
        : null;
      const replySnippet = replyTarget
        ? (typeof replyTarget.meta?.result === "string" ? replyTarget.meta.result : replyTarget.content).slice(0, 180)
        : null;
      const intent: GroupSendResult["intent"] = route?.progress ? "progress" : mode === "chat" ? "discussion" : mode === "board" ? "board" : "direct";
      const editable = intent === "discussion" && !control && !route?.resume && !route?.actionable;
      const userMeta: Record<string, unknown> = {
        ...(share ? { discussionOnly: true } : {}),
        ...(autoSwitchedMode ? { autoSwitchedMode } : {}),
        mode, intent, revision: 1, editState: !editable ? "protected" : clientOwner() ? "discussion" : "readonly",
        ...(requestHash ? { requestHash } : {})
      };
      const summonedSkills = requireSummonedSkillsPrompt(
        skillIds,
        this.services.skills.localSkillScanOptions({ workspacePath: group.project_path })
      );
      if (summonedSkills.resolved.length > 0) {
        userMeta.skills = summonedSkills.resolved.map((skill) => ({ id: skill.id, name: skill.name }));
      }
      if (replyTarget && replySnippet) {
        userMeta.replyTo = { id: replyTarget.id, author: replyAuthor, snippet: replySnippet };
      }
      const userMsg = daemonDb.appendGroupMessage({
        groupId,
        threadId,
        requestId,
        authorId: clientOwner(),
        sender: "user",
        botId: null,
        kind: "text",
        content,
        taskId: null,
        meta: userMeta
      });
      this.services.events.emit({ type: "group.message", groupId, threadId, message: userMsg });
      if (daemonDb.maybeAutoTitleGroupThread(groupId, threadId, content)) {
        this.services.events.emit({ type: "group.thread.updated", groupId, threadId });
      }

      const coordinator = this.services.autoDispatch.coordinator;
      if (control) {
        const result: GroupSendResult = { groupId, threadId, messageId: userMsg.id, mode, intent, dispatches: [] };
        if (requestId) daemonDb.saveGroupSendResult(result);
        coordinator.control(groupId, control, threadId);
        reply(result);
        return;
      }
      if (!share && !route?.progress) coordinator.supersede(groupId, threadId);
      if (mode === "chat") {
        // 无总控的群聊在 Bot 执行期间收到追加方向消息时，实时注入运行中的 Bot，不必等所有 Bot 结束。
        const desktopOwner = share ? undefined : clientOwner();
        const isQuestion = /[?？]\s*$/.test(content) || isGroupDiscussionOnly(content);
        let steered: Array<{ botId: string; botName: string; taskId: string; workerId: string }> = [];
        let chatTargets = targets;
        if (!route?.lead?.enabled && !share && !route?.progress && !isQuestion && desktopOwner && runningIds.size > 0) {
          const steerCandidateIds = explicitAddress
            ? targets.filter(bot => runningIds.has(bot.id)).map(bot => bot.id)
            : [...runningIds];
          if (steerCandidateIds.length > 0) {
            steered = this.services.dispatch.steerRunningGroupTasks({
              groupId,
              content,
              botIds: steerCandidateIds,
              desktopOwner
            });
            if (steered.length > 0) {
              const steeredSet = new Set(steered.map(s => s.botId));
              const notice = daemonDb.appendGroupMessage({
                groupId,
                threadId,
                sender: "system",
                botId: null,
                kind: "text",
                content: `已向运行中的「${steered.map(s => s.botName).join("、")}」注入新指示。`,
                taskId: null,
                meta: {
                  groupSteer: true,
                  steeredBots: steered.map(({ botId, botName, taskId }) => ({ botId, botName, taskId }))
                }
              });
              this.services.events.emit({ type: "group.message", groupId, threadId, message: notice });
              chatTargets = explicitAddress ? targets.filter(bot => !steeredSet.has(bot.id)) : [];
            }
          }
        }
        // 显式提及多位成员时才并发讨论，不建立工作树。
        const dispatches = [
          ...steered.map((s) => ({
            botId: s.botId,
            botName: s.botName,
            workerId: s.workerId,
            taskId: s.taskId,
            status: "running"
          })),
          ...chatTargets.map((bot) => ({
            botId: bot.id,
            botName: bot.name,
            workerId: "",
            taskId: "",
            status: "running"
          }))
        ];
        const result: GroupSendResult = { groupId, threadId, messageId: userMsg.id, mode, intent, dispatches };
        if (requestId) daemonDb.saveGroupSendResult(result);
        reply(result);
        if (chatTargets.length === 0 && !route?.lead?.enabled) return;
        const turn = {
          desktopOwner,
          discussionOnly: share,
          groupId,
          threadId,
          projectPath: group.project_path,
          targets: chatTargets,
          userContent: content,
          replyQuote: replyTarget && replySnippet ? `【用户引用了 ${replyAuthor} 的消息】\n${replySnippet}` : undefined,
          replyToId: userMsg.id,
          skillsPrompt: summonedSkills.prompt || undefined,
          executionOwner: route?.actionable ? clientOwner() : undefined
        };
        this.pending.add(userMsg.id);
        const work = route?.lead?.enabled ? coordinator.handle(turn, route) : this.services.discussion.runGroupChatDiscussion(turn);
        void work.catch(error => console.error("[group] discussion failed", error))
          .finally(() => this.pending.delete(userMsg.id));
      } else {
        const desktopOwner = clientOwner();
        const runningTargets = mode === "task" ? targets.filter(bot => runningIds.has(bot.id)) : [];
        const idleTargets = mode === "task" ? targets.filter(bot => !runningIds.has(bot.id)) : targets;
        const steered = runningTargets.length > 0 && desktopOwner
          ? this.services.dispatch.steerRunningGroupTasks({
              groupId,
              content,
              botIds: runningTargets.map(bot => bot.id),
              desktopOwner
            })
          : [];
        if (steered.length > 0) {
          const activePlan = daemonDb.currentGroupPlan(groupId, threadId);
          if (activePlan && !["completed", "cancelled"].includes(activePlan.state)) {
            daemonDb.appendGroupPlanGuidance(activePlan.sourceId, {
              messageId: userMsg.id,
              content,
              botIds: steered.map(s => s.botId)
            });
          }
          const steerMsg = daemonDb.appendGroupMessage({
            groupId,
            threadId,
            sender: "system",
            botId: null,
            kind: "text",
            content: `已向运行中的「${steered.map(s => s.botName).join("、")}」注入新指示。`,
            taskId: null,
            meta: {
              groupSteer: true,
              steeredBots: steered.map(({ botId, botName, taskId }) => ({ botId, botName, taskId }))
            }
          });
          this.services.events.emit({ type: "group.message", groupId, threadId, message: steerMsg });
        }
        const steeredSet = new Set(steered.map(s => s.botId));
        const dispatchTargets = mode === "task" ? targets.filter(bot => !steeredSet.has(bot.id)) : idleTargets;
        if (desktopOwner && dispatchTargets.length > 0) await prepareGroupModels(dispatchTargets);
        const createdDispatches = dispatchTargets.length > 0
          ? await this.services.dispatch.dispatchGroupWork({
              desktopOwner: desktopOwner === clientOwner() ? desktopOwner : undefined,
              groupId,
              threadId,
              projectPath: group.project_path,
              content,
              mode,
              targets: dispatchTargets,
              sourceMessageId: userMsg.id,
              skillPrompt: summonedSkills.prompt,
              quoteBlock: replyTarget && replySnippet ? `【用户引用了 ${replyAuthor} 的消息】\n${replySnippet}` : ""
            })
          : [];
        const activeDispatches = createdDispatches.filter((d) => Boolean(d.taskId));
        if (createdDispatches.length > 0) {
          const batchMsg = daemonDb.appendGroupMessage({
            groupId,
            threadId,
            sender: "system",
            botId: null,
            kind: "text",
            content: `已创建 ${activeDispatches.length} 个群聊并发任务会话`
              + (createdDispatches.length === activeDispatches.length ? "" : `，${createdDispatches.length - activeDispatches.length} 个未能派发`),
            taskId: null,
            meta: {
              taskSessionBatch: true,
              mode,
              prompt: content,
              replyToId: userMsg.id,
              dispatches: createdDispatches
            }
          });
          this.services.events.emit({ type: "group.message", groupId, threadId, message: batchMsg });
        }
        const dispatches = [
          ...steered.map(s => ({
            botId: s.botId,
            botName: s.botName,
            workerId: s.workerId,
            taskId: s.taskId,
            status: "running"
          })),
          ...createdDispatches
        ];
        const result: GroupSendResult = { groupId, threadId, messageId: userMsg.id, mode, intent, dispatches };
        if (requestId) daemonDb.saveGroupSendResult(result);
        reply(result);
      }
    })
  };
}
