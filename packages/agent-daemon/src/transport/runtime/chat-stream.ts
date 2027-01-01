import { parseCollabIntent } from "../../git/collab-intent.js";
import type { WebSocket } from "ws";
import type { CoreMessage } from "ai";
import type { AttachmentInfo, ChatMessageView, ChatTurnTarget } from "@myagent/protocol-sdk";
import { daemonDb, type BotRow } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import { timing } from "../../context/turn-timing.js";
import { createAttachmentReadTool, createDocumentOutput } from "../../documents/document-tools.js";
import { formatGeneratedAssetsNotice, ingestGeneratedAssets } from "../../system/generated-assets.js";
import { continueTextStream, publicTextStream, replaceTextStep } from "../../model-pool/text-continuation.js";
import { captureChatMemories } from "../../system/memory-auto.js";
import { isMemoryToolRequest } from "../../memory/tools.js";
import { historySync } from "../../system/history-sync.js";
import { engineSettings } from "../../system/settings.js";
import { chatPolicy, chatDocumentRule, type ChatStreamContext } from "../context/chat-context.js";
import { buildChatMessages } from "../context/chat-history.js";
import type { ChatMcpTurn } from "./chat-mcp.js";
import { chatBrowser } from "./chat-browser.js";
import type { DaemonRuntime } from "./daemon-runtime.js";

export class ChatStream {
  constructor(private readonly services: Pick<DaemonRuntime, "collab" | "plugins" | "chat" | "chatMcp" | "chatComputer" | "connections" | "events" | "memory" | "terminal">) {}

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
      browserOwner?: string;
      mcpOwner?: string;
      committedUserId?: number;
      gitTurn?: { owner: string; cwd?: string | null; id: number };
      replacement?: { target: ChatTurnTarget; owner?: string; user: {role: "user"; content: string; images: string[]; attachmentIds: string[]} };
      memoryCapture?: Omit<Parameters<typeof captureChatMemories>[0], "sessionId" | "assistantMessageId"> & { canSave(): boolean };
      memoryReadGuard?: () => boolean;
      memoryProjectPath?: string;
      memoryProjectOnly?: boolean;
      summaryTurn?: { userId: number; owner: string; canSave(): boolean };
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
    let mcp: ChatMcpTurn | undefined;
    let messageId: number | undefined;
    let committedUser: ChatMessageView | undefined;
    let committedAssistant: ChatMessageView | null = null;
    const edit = options.replacement;
    const persistReply = (content: string, complete = false) => {
      if (edit) {
        if (!complete || controller.signal.aborted || messageId) return;
        if (this.services.connections.agentOwner(ws) !== edit.owner) throw new Error("账号已切换，原对话未改动");
        const result = daemonDb.changeChatTurn(edit.target, {
          user: edit.user, assistant: { role: "assistant", content, artifactIds: persistedArtifactIds() }
        });
        messageId = result.ids[1];
        modelPool.clearContextSummaries();
        this.services.events.emit({ type: "memory.updated" });
        return;
      }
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
      if (edit) {
        const index = history.findIndex(row => row.id === edit.target.messageId && row.role === "user");
        if (index < 0) throw new Error("原消息不存在，请刷新后重试");
        history.splice(index, history.length - index, { ...history[index], ...edit.user });
      }
      const savedUser = history.at(-1);
      if (savedUser?.role === "user" && savedUser.id === options.committedUserId) {
        const { id, role, content, createdAt } = savedUser;
        committedUser = { id, role, content, createdAt, sessionId };
      }
      const turn = options.gitTurn;
      const git = turn && savedUser?.role === "user" && savedUser.id === turn.id && parseCollabIntent(savedUser.content);
      if (turn && git) {
        const current = () => !controller.signal.aborted && this.services.connections.agentOwner(ws) === turn.owner &&
          this.services.connections.isStdio(ws) && !this.services.connections.remotePairingIds.has(ws);
        const result = turn.cwd ? await this.services.collab.respond({ cwd: turn.cwd, owner: turn.owner,
          conversation: sessionId, messageId: String(turn.id), current,
          writable: () => engineSettings.get().sandbox.mode !== "read-only" }, git)
          : { content: "请先选择一个已登记项目，未执行 Git 操作。", gitOutcome: "blocked" as const };
        assistantText = current() ? result.content : "";
        if (assistantText) {
          persistReply(assistantText, true);
          this.services.connections.sendTo(ws, { type: "chat.delta", ...ids, delta: assistantText });
        }
        this.services.connections.sendTo(ws, { type: "chat.done", ...ids, messageId, committedTurn: committedTurn(), timing: sample(),
          gitOutcome: result.gitOutcome, cancelled: controller.signal.aborted, logicalModelId: "", endpointId: "", fellBack: false });
        return;
      }
      await this.services.plugins.pluginRuntimeReady;
      const remote = this.services.connections.remotePairingIds.has(ws);
      const supportsTools = modelPool.supportsChatTools(options.modelSelection);
      const contextWindow = modelPool.resolveContextWindow(options.modelSelection);
      const { messages, hasImages, documentRows } = await buildChatMessages(history, remote, {
        contextWindow,
        readToolName: supportsTools ? "attachment_read" : undefined
      });
      const attachmentReadTool = !remote && supportsTools && documentRows.length
        ? createAttachmentReadTool(documentRows, controller.signal, contextWindow)
        : undefined;
      const browser = chatBrowser(this.services.connections, {
        ws, owner: options.browserOwner, sessionId, signal: controller.signal, supportsTools,
        botId: options.activeBotId, expertId: options.expertId, request: savedUser?.content ?? ""
      });
      mcp = this.services.chatMcp.open({
        id: chatId, sessionId, signal: controller.signal, owner: options.mcpOwner,
        botId: options.activeBotId, expertId: options.expertId, projectPath: options.projectPath,
        request: savedUser?.content ?? "", system: currentSystem, supportsTools
      });
      const computer = this.services.chatComputer.open({
        ws, chatId, sessionId, signal: controller.signal, owner: options.mcpOwner,
        botId: options.activeBotId, expertId: options.expertId, request: savedUser?.content ?? "",
        modelSelection: options.modelSelection, supportsTools
      });
      const memoryTools = !remote
        && this.services.connections.isStdio(ws)
        && options.memoryReadGuard
        && supportsTools
        && isMemoryToolRequest(savedUser?.content ?? "")
        ? this.services.memory.createTools({
          projectPath: options.memoryProjectPath,
          botId: options.bot?.id,
          projectOnly: options.memoryProjectOnly,
          tracking: { threadKind: "chat", threadId: sessionId, turnId: chatId },
          canRead: options.memoryReadGuard,
          canSave: options.memoryCapture?.canSave
        })
        : undefined;
      const tools = {
        ...browser?.tools,
        ...computer?.tools,
        ...mcp.tools,
        ...memoryTools?.tools,
        ...(attachmentReadTool ? { attachment_read: attachmentReadTool } : {}),
        ...(offerDocumentTool && documents ? { create_document: documents.tool } : {})
      };
      const system = [currentSystem, documentRule, mcp.rule, computer?.rule, browser?.rule, memoryTools?.rule].filter(Boolean).join("\n\n");
      trace?.mark("preparedMs");
      const startStream = (continuationMessages: CoreMessage[]) => modelPool.streamWithFallback({
        traceId: chatId,
        expertId: options.bot?.expert_id ?? options.expertId ?? "user-chat",
        tier: hasImages ? "vision" : options.modelSelection?.strict && options.modelSelection.preferredModelId ? undefined : "fast",
        ...options.modelSelection,
        ...(routed ? { endpointId: routed.endpointId, logicalModelId: routed.logicalModelId, preferredModelId: routed.logicalModelId, source: undefined, actualModelName: undefined, strict: true } : {}),
        temperature: options.temperature,
        contextSources: options.contextSources,
        system, tools: Object.keys(tools).length ? tools : undefined,
        maxSteps: computer?.tools ? 24 : mcp?.tools || browser?.tools ? 12 : attachmentReadTool ? 8 : memoryTools?.tools ? 6 : offerDocumentTool ? 5 : undefined,
        messages: continuationMessages,
        abortSignal: controller.signal,
        onCompactingChange: (active) => this.services.connections.sendTo(ws, { type: "chat.compaction", ...ids, active }),
        onRetry: ({ attempt, delayMs }) => {
          reasoningActive = false;
          this.services.connections.sendTo(ws, { type: "chat.retry", ...ids, attempt, waitMs: delayMs });
        },
        ephemeral: false,
        ociraSessionId: sessionId,
        contextOwner: ["chat", edit ? chatId : sessionId, options.activeBotId ?? "", this.services.connections.remotePairingIds.has(ws) ? "remote" : "desktop"],
        getCliSessionId: (cliKind) => {
          if (edit) return undefined;
          const cached = daemonDb.getChatCliSession(sessionId, cliKey(cliKind));
          return cached?.startsWith(cliContext) ? cached.slice(cliContext.length) || undefined : undefined;
        },
        onCliSessionId: (cliKind, cliSessionId) =>
          edit ? undefined : daemonDb.setChatCliSession(sessionId, cliKey(cliKind), cliContext + cliSessionId),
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

      if (edit && !controller.signal.aborted && !replyComplete) throw new Error("回复未完成，保留原对话");
      const notice = await documents?.finish(assistantText, replyComplete);
      if (notice && !controller.signal.aborted) {
        const delta = assistantText.trim() ? "\n\n" + notice : notice;
        assistantText += delta;
        this.services.connections.sendTo(ws, { type: "chat.delta", ...ids, delta });
      }
      if (!controller.signal.aborted && !assistantText.trim() && !artifacts.length) {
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
      if ((assistantText.trim() || artifacts.length) && daemonDb.getChatSession(sessionId)) {
        persistReply(assistantText, true);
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
      if (replyComplete && assistantMessageId !== undefined && !controller.signal.aborted && !artifacts.length && memoryCapture?.canSave()) {
        let explicitSaved = 0;
        this.services.memory.completeMemoryCapture(() => {
          explicitSaved = captureChatMemories({ sessionId, assistantMessageId, ...memoryCapture });
          return explicitSaved;
        });
        // Run asynchronous automated extraction & consolidation for natural
        // preferences, project conventions, decisions, and troubleshooting lessons.
        if (explicitSaved === 0 && assistantText.trim()) {
          this.services.memory.scheduleAutoCapture({
            threadKind: "chat",
            threadId: sessionId,
            turnId: String(memoryCapture.userMessageId),
            userMessage: memoryCapture.rawUserMessage,
            assistantReply: assistantText,
            projectPath: memoryCapture.projectPath,
            botId: memoryCapture.botId,
            canSave: memoryCapture.canSave
          });
        }
      }
      const summary = options.summaryTurn;
      if (replyComplete && summary?.canSave() && assistantMessageId && !controller.signal.aborted && !artifacts.length && assistantText.trim()) {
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
      mcp?.close?.();
      this.services.chat.activeChats.delete(chatId);
      this.services.terminal.keepAwake.release();
      if (options.bot) this.services.events.emit({ type: "chat.session.updated", botId: options.bot.id, sessionId, requestId: options.requestId });
    }
  }
}
