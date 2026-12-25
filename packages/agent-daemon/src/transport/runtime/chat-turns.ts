import { randomUUID } from "node:crypto";
import path from "node:path";
import type { WebSocket } from "ws";
import { simplifyTaskTitle, type ChatSendInput, isBotCreatedKickoff } from "@myagent/protocol-sdk";
import { namedAgentOwner } from "../named-agent-runtime.js";
import { daemonDb } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import { attachmentDataURL, isImageAttachment, parseTaskAttachmentIds, requireAttachments } from "../../system/attachments.js";
import { attachmentTitle, buildAttachmentContext } from "../../documents/document-tools.js";
import { planDocuments } from "../../documents/document-intent.js";
import { memoryCaptureEnabled } from "../../system/memory-auto.js";
import { explicitMemoryRevision } from "../../system/thread-memory.js";
import { historySync } from "../../system/history-sync.js";
import { engineSettings } from "../../system/settings.js";
import { buildChatContext } from "../context/chat-context.js";
import { chatTextOf, chatImagesOf } from "../context/chat-history.js";
import type { DaemonRuntime } from "./daemon-runtime.js";

export class ChatTurns {
  constructor(private readonly services: Pick<DaemonRuntime,
    | "bots" | "chat" | "chatStream" | "connections" | "projects" | "skills"
  >) {}

  async acceptChatTurn(ws: WebSocket, reply: (result: unknown) => void, input: ChatSendInput) {
    const bot = input.botId ? this.services.bots.requireBot(input.botId) : undefined;
    if (bot && !bot.enabled) throw new Error("Bot 已暂停，请先启用");
    const existing = this.services.chat.chatSessionForTurn(input.sessionId, bot?.id);
    if (existing) this.services.chat.namedAgents.assertOwns(existing.id, this.services.connections.agentOwner(ws));
    const incomingProject = input.projectPath?.trim() || undefined;
    // The session's backup scope is fixed on its first turn. A temporary @Bot
    // never changes scope and cannot route another project's context into it.
    const chosenProject = bot?.project_path ?? incomingProject;
    if (existing?.projectPath) {
      if ([incomingProject, bot?.project_path].some((value) => value && path.resolve(value) !== existing.projectPath)) {
        throw new Error("该会话已绑定其他项目，请在目标项目中新建会话");
      }
    }
    const sessionProject = existing?.projectPath ?? chosenProject;
    const last = input.messages.at(-1);
    const attached = requireAttachments(parseTaskAttachmentIds(input.attachmentIds));
    if (this.services.connections.remotePairingIds.has(ws) && attached.some((row) => !isImageAttachment(row))) throw new Error("文档附件仅支持本机桌面端");
    if (attached.length > 0 && last?.role !== "user") throw new Error("附件必须随用户消息发送");
    if (bot && (last?.role !== "user" || (!chatTextOf(last.content).trim() && !chatImagesOf(last.content).length && !attached.length))) {
      throw new Error("请输入消息");
    }
    const sessionId = existing?.id ?? `cs_${randomUUID()}`;
    const lastText = chatTextOf(last?.content).trim();
    const lastImages = [...chatImagesOf(last?.content), ...attached.filter(isImageAttachment).map(attachmentDataURL)];
    const docIds = attached.filter((row) => !isImageAttachment(row)).map((row) => row.id);
    // Reject a damaged/encrypted/no-text upload before writing the user turn. Recheck the session
    // afterward because another client may have started a reply while the parser was running.
    if (docIds.length) {
      await buildAttachmentContext(attached, true);
      if (existing) this.services.chat.chatSessionForTurn(existing.id, bot?.id);
    }
    const firstUser = input.messages.find((message) => message.role === "user");
    const isFirstRunKickoff = Boolean(bot && isBotCreatedKickoff(lastText));
    // 重试未收到回复的首聊引导或失败消息时复用已落库的最后一条用户消息，避免每次重试都追加同一条消息。
    const previous = existing && last?.role === "user" && (isFirstRunKickoff || input.retry)
      ? daemonDb.getChatMessages(sessionId, 1)[0]
      : undefined;
    const sameImages =
      (previous?.images?.length ?? 0) === lastImages.length &&
      lastImages.every((img, idx) => previous?.images?.[idx] === img);
    const sameDocs = (!input.attachmentIds && input.retry) || JSON.stringify(previous?.attachmentIds ?? []) === JSON.stringify(docIds);
    const reusePreviousUser = previous?.role === "user" && previous.content === lastText && sameImages && sameDocs;
    const incoming = existing || bot ? (last?.role === "user" && !reusePreviousUser ? [last] : []) : input.messages;
    const summonedBot = !existing?.groupId && input.summonedBotId ? this.services.bots.requireBot(input.summonedBotId) : undefined;
    if (summonedBot && !summonedBot.enabled) throw new Error("Bot 已暂停，请先启用");
    if (sessionProject && summonedBot?.project_path && path.resolve(sessionProject) !== path.resolve(summonedBot.project_path)) {
      throw new Error("不能在已绑定项目的会话中召唤其他项目的 Bot");
    }
    const { activeBot, memoryProjectPath, selectedExpert, instructions, botFirstRunSystem, contextSources, assetProject, saveAssets } =
      buildChatContext({
        input, bot, summonedBot, lastText, sessionId, existing, sessionProject, incomingProject, isFirstRunKickoff,
        remote: this.services.connections.remotePairingIds.has(ws),
        owner: () => this.services.connections.agentOwner(ws),
        projectGuidance: this.services.projects.projectGuidance,
        skillOptions: extra => this.services.skills.localSkillScanOptions(extra)
      });
    const defaultTitle = isFirstRunKickoff
      ? "初始化向导"
      : simplifyTaskTitle(chatTextOf(firstUser?.content)) || attachmentTitle(attached) || "新对话";
    const appended = daemonDb.appendChatTurn({
      sessionId,
      botId: bot?.id,
      newTitle: existing ? undefined : defaultTitle,
      projectPath: this.services.connections.remotePairingIds.has(ws) ? undefined : sessionProject,
      messages: incoming.flatMap((message) => message.role === "system" ? [] : [{
        role: message.role,
        content: chatTextOf(message.content),
        images: message === last ? lastImages : chatImagesOf(message.content),
        attachmentIds: message === last && docIds.length ? docIds : undefined
      }])
    });
    if ((existing?.title === "新对话" || existing?.title === "初始化向导") && lastText && !isFirstRunKickoff) {
      daemonDb.renameChatSession(sessionId, simplifyTaskTitle(lastText) || lastText.slice(0, 40));
    }
    historySync.poke();
    // Fast reconciliation is opt-in, local-only, and never repeats image data
    // over IPC. A scripted/imported multi-message turn uses full history.
    const committedUserId = input.committedTurnV1 && this.services.connections.isStdio(ws) && !this.services.connections.remotePairingIds.has(ws)
      && input.messages.length === 1 && last?.role === "user" && lastText.length <= 32_768
      && lastImages.length === 0 && !docIds.length && !previous?.attachmentIds?.length
        ? (reusePreviousUser ? previous?.id : appended.length === 1 ? appended[0] : undefined)
        : undefined;
    const rememberUserId = appended.length === 1 ? appended[0] : undefined;
    const explicitRevision = this.services.connections.isStdio(ws) && memoryCaptureEnabled() && this.services.connections.agentOwner(ws)
      ? explicitMemoryRevision({ kind: "chat", id: sessionId }) : undefined;
    // Only an explicit statement from the authenticated local desktop can be
    // captured. Never scan pasted histories, group threads, images or documents.
    const memoryCapture = this.services.connections.isStdio(ws) && !this.services.connections.remotePairingIds.has(ws)
      && !existing?.groupId && !isFirstRunKickoff && !input.retry && !summonedBot
      && input.messages.length === 1 && last?.role === "user" && Boolean(lastText)
      && !lastImages.length && !attached.length && !previous?.attachmentIds?.length
      && rememberUserId !== undefined && explicitRevision !== undefined
        ? { userMessageId: rememberUserId, rawUserMessage: lastText, revision: explicitRevision,
            projectPath: input.projectPath ?? memoryProjectPath ?? undefined, botId: bot?.id }
        : undefined;
    const chatId = `chat_${randomUUID()}`;
    reply({ chatId, sessionId, status: "accepted" });
    void this.services.chatStream.runChatStream(ws, chatId, sessionId, {
      bot,
      activeBotId: activeBot?.id,
      committedUserId,
      memoryCapture,
      summaryTurn: sessionProject && this.services.connections.isStdio(ws) && rememberUserId && !bot && !summonedBot && !existing?.groupId && !input.retry && !input.skillIds?.length
        && input.messages.length === 1 && last?.role === "user" && !lastImages.length && !attached.length && Boolean(lastText)
        && engineSettings.get().personalization.memoryEnabled && this.services.connections.agentOwner(ws)
          ? { userId: rememberUserId, owner: namedAgentOwner() } : undefined,
      expertId: summonedBot?.expert_id ?? selectedExpert?.id,
      temperature: selectedExpert?.modelPreference.temperature,
      requestId: input.requestId,
      modelSelection: bot
        ? modelPool.selectBotModel(input.preferredModelId?.trim() || bot.preferred_model_id,
          input.reasoningEffort ?? (!input.preferredModelId?.trim() || input.preferredModelId.trim() === bot.preferred_model_id
            ? bot.reasoning_effort : undefined))
        : summonedBot && !input.preferredModelId?.trim() && summonedBot.preferred_model_id
          ? modelPool.selectBotModel(summonedBot.preferred_model_id, summonedBot.reasoning_effort)
          : { preferredModelId: input.preferredModelId ?? selectedExpert?.modelPreference.preferredModelId,
            strict: input.strict, reasoningEffort: input.reasoningEffort },
      // The onboarding guide applies only to the first reply. Keep it out of
      // the persistent policy fingerprint without parsing or stripping user text.
      system: instructions, botFirstRunSystem, contextSources,
      documentPlan: last?.role === "user" && !this.services.connections.remotePairingIds.has(ws) && !existing?.groupId && !isFirstRunKickoff
        ? planDocuments(lastText) : undefined,
      projectPath: assetProject,
      saveAssets
    });
  }
}
