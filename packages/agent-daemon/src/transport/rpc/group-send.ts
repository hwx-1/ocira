import { createHash } from "node:crypto";
import { z } from "zod";
import { routeGroupTargets, type GroupSendResult } from "@myagent/protocol-sdk";
import { publicGroupSource } from "../../system/group-handoff.js";
import { daemonDb, type BotRow } from "../../db/sqlite.js";
import { requireSummonedSkillsPrompt } from "../../skills/local-skills.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";
import { MAX_BOARD_AUTO_DISPATCH_BOTS } from "../runtime/group-auto-dispatch.js";

export class GroupSendRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "autoDispatch" | "discussion" | "dispatch" | "events" | "skills">) {}

  readonly routes: RpcRoutes = {
    "group.send": async ({ params, clientOwner, reply }) => {
      const groupId = String(params.groupId || "");
      const group = daemonDb.getGroup(groupId);
      if (!group) throw new Error("群聊不存在");
      const content = String(params.content || "").trim();
      if (!content) throw new Error("消息内容不能为空");
      const mode: "chat" | "task" | "board" = params.mode === "chat" ? "chat" : params.mode === "board" ? "board" : "task";
      const replyToId = typeof params.replyToId === "number" && Number.isSafeInteger(params.replyToId)
        ? params.replyToId : null;
      const skillIds = this.services.skills.parseSkillIds(params.skillIds);
      // 界面上一次性多选的派活对象：优先于正文里的 @ 解析，仅命中已启用的群成员。
      const targetBotIds = params.targetBotIds === undefined ? undefined
        : z.array(z.string().min(1).max(128)).max(50).parse(params.targetBotIds);
      const requestId = params.requestId === undefined ? undefined
        : z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/).parse(params.requestId);
      const requestHash = requestId
        ? createHash("sha256")
          .update(JSON.stringify([
            mode, content, replyToId, skillIds,
            ...(targetBotIds && targetBotIds.length > 0 ? [targetBotIds] : [])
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
        ? publicGroupSource(groupId, replyToId) ?? null
        : null;
      const bots = daemonDb
        .listGroupMembers(groupId)
        .map((id) => daemonDb.getBot(id))
        .filter((b): b is BotRow => Boolean(b));
      if (bots.length === 0) throw new Error("群聊不存在可派发的成员，请先添加 Bot");
      const boardItems = mode === "board" ? daemonDb.listGroupBoardTasks(groupId) : undefined;
      if (boardItems && !boardItems.some(item => item.status === "open")) {
        throw new Error("没有待认领任务；请检查前置任务、审批或执行状态");
      }
      const targets = routeGroupTargets(bots, content, mode, {
        replyBotId: replyTarget?.botId ?? undefined,
        targetIds: targetBotIds,
        boardSlots: MAX_BOARD_AUTO_DISPATCH_BOTS,
        boardItems,
        claimingIds: boardItems ? this.services.autoDispatch.boardClaimingBotIds(groupId) : undefined,
        busyIds: boardItems ? this.services.dispatch.busyGroupBotIds(groupId) : undefined
      });
      if (targets.length === 0) throw new Error(mode === "board"
        ? "任务已有成员在处理，或指定成员不在群内、已暂停或正在忙"
        : targetBotIds && targetBotIds.length > 0
          ? "所选成员不在群内或已暂停，请重新选择后重试"
          : "这条消息的 Bot 已暂停，请先启用");

      const replyAuthor = replyTarget
        ? replyTarget.sender === "user"
          ? "用户"
          : bots.find((b) => b.id === replyTarget.botId)?.name ?? "系统"
        : null;
      const replySnippet = replyTarget
        ? (typeof replyTarget.meta?.result === "string" ? replyTarget.meta.result : replyTarget.content).slice(0, 180)
        : null;
      const intent: GroupSendResult["intent"] = mode === "chat" ? "discussion" : mode === "board" ? "board" : "direct";
      const userMeta: Record<string, unknown> = { mode, intent, ...(requestHash ? { requestHash } : {}) };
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
        requestId,
        sender: "user",
        botId: null,
        kind: "text",
        content,
        taskId: null,
        meta: userMeta
      });
      this.services.events.emit({ type: "group.message", groupId, message: userMsg });

      if (mode === "chat") {
        // 显式提及多位成员时才并发讨论，不建立工作树。
        const dispatches = targets.map((bot) => ({
          botId: bot.id,
          botName: bot.name,
          workerId: "",
          taskId: "",
          status: "running"
        }));
        const result: GroupSendResult = { groupId, messageId: userMsg.id, mode, intent, dispatches };
        if (requestId) daemonDb.saveGroupSendResult(result);
        reply(result);
        void this.services.discussion.runGroupChatDiscussion({
          groupId,
          projectPath: group.project_path,
          targets,
          userContent: content,
          replyQuote: replyTarget && replySnippet ? `【用户引用了 ${replyAuthor} 的消息】\n${replySnippet}` : undefined,
          replyToId: userMsg.id,
          skillsPrompt: summonedSkills.prompt || undefined
        });
      } else {
        const dispatches = await this.services.dispatch.dispatchGroupWork({
          desktopOwner: clientOwner(),
          groupId,
          projectPath: group.project_path,
          content,
          mode,
          targets,
          sourceMessageId: userMsg.id,
          skillPrompt: summonedSkills.prompt,
          quoteBlock: replyTarget && replySnippet ? `【用户引用了 ${replyAuthor} 的消息】\n${replySnippet}` : ""
        });
        const activeDispatches = dispatches.filter((d) => Boolean(d.taskId));
        if (dispatches.length > 0) {
          const batchMsg = daemonDb.appendGroupMessage({
            groupId,
            sender: "system",
            botId: null,
            kind: "text",
            content: `已创建 ${activeDispatches.length} 个群聊并发任务会话`
              + (dispatches.length === activeDispatches.length ? "" : `，${dispatches.length - activeDispatches.length} 个未能派发`),
            taskId: null,
            meta: {
              taskSessionBatch: true,
              mode,
              prompt: content,
              replyToId: userMsg.id,
              dispatches
            }
          });
          this.services.events.emit({ type: "group.message", groupId, message: batchMsg });
        }
        const result: GroupSendResult = { groupId, messageId: userMsg.id, mode, intent, dispatches };
        if (requestId) daemonDb.saveGroupSendResult(result);
        reply(result);
      }
    }
  };
}
