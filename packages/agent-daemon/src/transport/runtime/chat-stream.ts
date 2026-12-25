import type { WebSocket } from "ws";
import type { CoreMessage } from "ai";
import type { AttachmentInfo, ChatMessageView } from "@myagent/protocol-sdk";
import { daemonDb, type BotRow } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import { timing } from "../../context/turn-timing.js";
import { createDocumentOutput } from "../../documents/document-tools.js";
import { formatGeneratedAssetsNotice, ingestGeneratedAssets } from "../../system/generated-assets.js";
import { continueTextStream, publicTextStream, replaceTextStep } from "../../model-pool/text-continuation.js";
import { captureChatMemories } from "../../system/memory-auto.js";
import { historySync } from "../../system/history-sync.js";
import { engineSettings } from "../../system/settings.js";
import { chatPolicy, chatDocumentRule, type ChatStreamContext } from "../context/chat-context.js";
import { buildChatMessages } from "../context/chat-history.js";
import type { DaemonRuntime } from "./daemon-runtime.js";

export class ChatStream {
  constructor(private readonly services: Pick<DaemonRuntime, "chat" | "connections" | "events" | "memory" | "terminal">) {}

  /**
   * 多轮对话流：会话历史由 daemon 持久化并按 sessionId 续接，
   * 用户消息（含图片）在 chat.send  handler 中已落库，这里只负责流式生成与助手消息落库。
   */
  async runChatStream(
    ws: WebSocket,
    chatId: string,
    sessionId: string,
    options: ChatStreamContext & {
      bot?: BotRow;
      committedUserId?: number;
      memoryCapture?: Omit<Parameters<typeof captureChatMemories>[0], "sessionId" | "assistantMessageId">;
      summaryTurn?: { userId: number; owner: string };
      expertId?: string;
      temperature?: number;
      requestId?: string;
    }
  ) {
    const controller = new AbortController();
    this.services.chat.activeChats.set(chatId, { controller, owner: ws, sessionId, botId: options.bot?.id });
    this.services.terminal.keepAwake.acquire();
    const ids = { chatId, sessionId, requestId: options.requestId };
    const { cliContext, currentSystem, offerDocumentTool } = chatPolicy(options, this.services.connections.remotePairingIds.has(ws));
    const cliKey = (kind: string) => this.services.connections.remotePairingIds.has(ws) ? `remote:${kind}` : kind;
    // Only the initiating desktop receives this ephemeral numeric sample.
    const trace = timing();
    const sample = () => this.services.connections.isStdio(ws) && !this.services.connections.remotePairingIds.has(ws) ? trace?.snapshot() : undefined;
    let messageId: number | undefined;
    let committedUser: ChatMessageView | undefined;
    let committedAssistant: ChatMessageView | null = null;
    const persistReply = (content: string) => {
      const createdAt = Date.now();
      messageId = daemonDb.appendChatMessage({ sessionId, role: "assistant", content, artifactIds: persistedArtifactIds(), createdAt });
      if (committedUser && content.length <= 65_536) {
        committedAssistant = { id: messageId, sessionId, role: "assistant", content, createdAt,
          artifacts: artifacts.length ? artifacts : undefined };
      }
    };
    const committedTurn = () => committedUser && (messageId === undefined || committedAssistant)
      ? { user: committedUser, assistant: committedAssistant } : undefined;
    let reasoningActive = false;
    const markReasoning = () => {
      if (reasoningActive) return;
      reasoningActive = true;
      this.services.connections.sendTo(ws, { type: "chat.thinking", ...ids, active: true });
    };

    let routed: { endpointId: string; logicalModelId: string } | null = null;
    let assistantText = "";
    const artifacts: AttachmentInfo[] = [];
    const documents = options.documentPlan ? createDocumentOutput(options.documentPlan, (artifact) => artifacts.push(artifact), controller.signal) : undefined;
    const documentRule = chatDocumentRule(offerDocumentTool, documents);
    const persistedArtifactIds = () => artifacts.length ? artifacts.map((artifact) => artifact.id) : undefined;
    try {
      // 原始历史保留在 DB；模型窗口不足时由上下文管理器摘要，而不是静默丢弃 40 条以前的消息。
      const history = daemonDb.getChatMessages(sessionId, -1);
      const savedUser = history.at(-1);
      if (savedUser?.role === "user" && savedUser.id === options.committedUserId) {
        const { id, role, content, createdAt } = savedUser;
        committedUser = { id, role, content, createdAt, sessionId };
      }
      const { messages, hasImages } = await buildChatMessages(history, this.services.connections.remotePairingIds.has(ws));

      trace?.mark("preparedMs");
      const startStream = (continuationMessages: CoreMessage[]) => modelPool.streamWithFallback({
        traceId: chatId,
        expertId: options.bot?.expert_id ?? options.expertId ?? "user-chat",
        tier: hasImages ? "vision" : options.modelSelection?.strict && options.modelSelection.preferredModelId ? undefined : "fast",
        ...options.modelSelection,
        ...(routed ? { endpointId: routed.endpointId, logicalModelId: routed.logicalModelId, preferredModelId: routed.logicalModelId, source: undefined, actualModelName: undefined, strict: true } : {}),
        temperature: options.temperature,
        contextSources: options.contextSources,
        system: documentRule ? `${currentSystem}\n\n${documentRule}` : currentSystem,
        tools: offerDocumentTool && documents ? { create_document: documents.tool } : undefined,
        maxSteps: offerDocumentTool ? 5 : undefined,
        messages: continuationMessages,
        abortSignal: controller.signal,
        onCompactingChange: (active) => this.services.connections.sendTo(ws, { type: "chat.compaction", ...ids, active }),
        onRetry: ({ attempt, delayMs }) => {
          reasoningActive = false;
          this.services.connections.sendTo(ws, { type: "chat.retry", ...ids, attempt, waitMs: delayMs });
        },
        ephemeral: false,
        ociraSessionId: sessionId,
        contextOwner: ["chat", sessionId, options.activeBotId ?? "", this.services.connections.remotePairingIds.has(ws) ? "remote" : "desktop"],
        getCliSessionId: (cliKind) => {
          const cached = daemonDb.getChatCliSession(sessionId, cliKey(cliKind));
          return cached?.startsWith(cliContext) ? cached.slice(cliContext.length) || undefined : undefined;
        },
        onCliSessionId: (cliKind, cliSessionId) =>
          daemonDb.setChatCliSession(sessionId, cliKey(cliKind), cliContext + cliSessionId),
        onRoute: (info) => {
          if (routed && routed.endpointId !== info.endpointId) {
            reasoningActive = false;
            this.services.connections.sendTo(ws, { type: "chat.retry", ...ids, attempt: 1, waitMs: 0 });
          }
          routed = info;
        }
      }).fullStream;

      // 消费 fullStream 而非 textStream：ai v4 的 textStream 会吞掉错误导致请求永不收敛，
      // fullStream 的 error part 可显式抛出，finish part 携带真实 usage
      let usageInfo: { promptTokens?: number; completionTokens?: number } | undefined;
      let replyComplete = false;
      const stream = offerDocumentTool ? publicTextStream(startStream(messages)) : continueTextStream(messages, startStream, controller.signal);
      for await (const part of stream) {
        if (part.type === "text-delta" && typeof part.textDelta === "string") {
          if (part.textDelta.trim()) trace?.mark("firstTextMs");
          reasoningActive = false;
          assistantText += part.textDelta;
          this.services.connections.sendTo(ws, { type: "chat.delta", ...ids, delta: part.textDelta });
        } else if (part.type === "step-finish") {
          assistantText = replaceTextStep(assistantText, part);
        } else if (part.type === "reasoning" && "textDelta" in part && typeof part.textDelta === "string" && part.textDelta) {
          markReasoning();
        } else if (part.type === "error") {
          throw part.error instanceof Error ? part.error : new Error(String(part.error));
        } else if (part.type === "finish") {
          replyComplete = part.finishReason === "stop" || part.finishReason === undefined;
          usageInfo = part.usage;
        }
      }

      const notice = await documents?.finish(assistantText, replyComplete);
      if (notice && !controller.signal.aborted) {
        const delta = assistantText.trim() ? "\n\n" + notice : notice;
        assistantText += delta;
        this.services.connections.sendTo(ws, { type: "chat.delta", ...ids, delta });
      }
      if (options.bot && !controller.signal.aborted && !assistantText.trim()) {
        throw new Error("模型没有返回回复内容，请重试或切换模型。");
      }
      // 只有本轮开始时已开启，且回复结束时仍允许写入，才保存素材。
      if (options.saveAssets && assistantText.trim() && !controller.signal.aborted) {
        const before = assistantText;
        const ingested = ingestGeneratedAssets({ text: before, projectPath: options.projectPath, sandbox: engineSettings.get().sandbox });
        if (ingested.assets.length > 0) {
          assistantText = ingested.text;
          const delta = ingested.text.startsWith(before)
            ? ingested.text.slice(before.length)
            : `\n\n${formatGeneratedAssetsNotice(ingested.assets)}`;
          if (delta) this.services.connections.sendTo(ws, { type: "chat.delta", ...ids, delta });
        }
      }
      if (assistantText.trim() && daemonDb.getChatSession(sessionId)) {
        persistReply(assistantText);
      }
      const hit = routed as { endpointId: string; logicalModelId: string } | null;
      this.services.connections.sendTo(ws, {
        type: "chat.done", messageId, committedTurn: committedTurn(), timing: sample(),
        ...ids,
        artifacts: artifacts.length ? artifacts : undefined,
        cancelled: controller.signal.aborted,
        logicalModelId: hit?.logicalModelId ?? "",
        endpointId: hit?.endpointId ?? "",
        fellBack: Boolean(options.modelSelection?.preferredModelId && hit && hit.logicalModelId !== options.modelSelection.preferredModelId),
        usage: usageInfo
          ? { inputTokens: usageInfo.promptTokens ?? 0, outputTokens: usageInfo.completionTokens ?? 0 }
          : undefined
      });
      const assistantMessageId = messageId;
      const memoryCapture = options.memoryCapture;
      if (assistantMessageId !== undefined && !controller.signal.aborted && memoryCapture) {
        this.services.memory.completeMemoryCapture(() => captureChatMemories({ sessionId, assistantMessageId, ...memoryCapture }));
      }
      const summary = options.summaryTurn;
      if (summary && assistantMessageId && !controller.signal.aborted && !artifacts.length && assistantText.trim()) {
        this.services.memory.completeMemoryCapture(() => {
          this.services.memory.summaries?.attest({ kind: "chat", id: sessionId }, summary.owner, summary.userId, String(assistantMessageId));
          return 0;
        });
      }
    } catch (err) {
      if (controller.signal.aborted) {
        // 手动停止：已生成的部分也落库，保留对话现场
        if ((assistantText.trim() || artifacts.length) && daemonDb.getChatSession(sessionId)) {
          persistReply(assistantText);
        }
        const hit = routed as { endpointId: string; logicalModelId: string } | null;
        this.services.connections.sendTo(ws, {
          type: "chat.done", messageId, committedTurn: committedTurn(), timing: sample(),
          ...ids,
          artifacts: artifacts.length ? artifacts : undefined,
          cancelled: true,
          logicalModelId: hit?.logicalModelId ?? "",
          endpointId: hit?.endpointId ?? "",
          fellBack: false
        });
      } else {
        // Keep already generated content visible and recoverable on interruption.
        if ((assistantText.trim() || artifacts.length) && daemonDb.getChatSession(sessionId)) persistReply(`${assistantText.trim()}\n\n（回复中断，内容未完成）`);
        this.services.connections.sendTo(ws, { type: "chat.error", ...ids, messageId, committedTurn: committedTurn(), timing: sample(), message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      // 成功、停止后部分消息落库均已发生；错误无新消息时只是一次轻量扫描提示。
      historySync.poke();
      this.services.chat.activeChats.delete(chatId);
      this.services.terminal.keepAwake.release();
      if (options.bot) this.services.events.emit({ type: "chat.session.updated", botId: options.bot.id, sessionId, requestId: options.requestId });
    }
  }
}
