import { RemotePolicy } from "../../system/remote-policy.js";
import { WebSocket } from "ws";
import { ChatTurnTarget, ChatSendInputSchema, type ChatMessageView } from "@myagent/protocol-sdk";
import { NamedAgentRuntime } from "../named-agent-runtime.js";
import { daemonDb } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import { TurnTiming } from "../../context/turn-timing.js";
import { getAttachmentInfo } from "../../system/attachments.js";
import { historySync } from "../../system/history-sync.js";
import { chatTaskView } from "../context/chat-history.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import { guardRoutes, routeGroup, type RpcRoutes } from "./context.js";

interface ActiveChat {
  controller: AbortController;
  owner: WebSocket;
  sessionId: string;
  botId?: string;
}

export class ChatRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "chatTurns" | "connections" | "events" | "tasks">) {}

  activeChats = new Map<string, ActiveChat>();
  readonly namedAgents = new NamedAgentRuntime((sessionId) =>
    [...this.activeChats.values()].some((chat) => chat.sessionId === sessionId));

  chatSessionForTurn(sessionId?: string, botId?: string) {
    if (sessionId === undefined) return undefined;
    const session = daemonDb.getChatSession(sessionId);
    if (!session) {
      throw new Error(botId ? "Bot 会话不存在" : "会话不存在或已删除，请刷新后重新选择会话");
    }
    if (session.botId !== (botId ?? null)) throw new Error("该会话属于其他对话");
    if (session.groupId && (!botId || !daemonDb.getGroup(session.groupId) || !daemonDb.listGroupMembers(session.groupId).includes(botId))) {
      throw new Error("该 Bot 不在这个群聊中");
    }
    if (session.archivedAt && botId) throw new Error("请先恢复已归档的会话");
    // Named-agent pairs are reserved atomically and excluded from ordinary
    // model context, so a chat reply need not wait for them to finish.
    this.assertChatIdle(session.id, true);
    return session;
  }

  private assertChatIdle(sessionId: string, allowNamedAgents = false) {
    if (!allowNamedAgents && this.namedAgents.busy(sessionId)) throw new Error("请先等待或取消此会话的智能体任务");
    if ([...this.activeChats.values()].some((chat) => chat.sessionId === sessionId)) {
      throw new Error("该会话正在回复，请等待回复结束");
    }
  }

  disconnect(ws: WebSocket) {
    for (const chat of this.activeChats.values()) {
      if (chat.owner === ws) chat.controller.abort();
    }
  }

  readonly routes: RpcRoutes = guardRoutes(({ method, params }) => {
    if (method.startsWith("chat.") && params.sessionId) {
      const botId = daemonDb.getChatSession(String(params.sessionId))?.botId;
      if (botId && !daemonDb.botVisibleToAccount(botId)) throw new Error("会话不存在");
    }
  }, {
    ...routeGroup(["agent.invoke", "agent.runs", "agent.cancel", "agent.retry"], ({ method, params, ws, clientOwner, reply }) => {
      if (!clientOwner()) throw new Error("智能体任务仅支持本机桌面端");
      const result = this.namedAgents.handle(method, params, {
        connected: () => this.services.connections.clients.has(ws) && this.services.connections.isAuthed(ws) && ws.readyState === WebSocket.OPEN,
        notify: (run) => this.services.connections.sendTo(ws, { type: "agent.run.updated", run })
      });
      reply(result);
    }),
    "chat.editMessage": async ({ params, ws, reply, clientOwner }) => {
      const target = ChatTurnTarget.parse(params);
      this.namedAgents.assertOwns(target.sessionId, clientOwner());
      this.assertChatIdle(target.sessionId);
      daemonDb.checkChatTarget(target, true);
      const input = ChatSendInputSchema.parse(params);
      if (input.retry || input.messages.length !== 1 || input.messages[0].role !== "user") {
        throw new Error("编辑仅支持替换一条用户消息");
      }
      await new TurnTiming().run(() => this.services.chatTurns.acceptChatTurn(ws, reply, input, target));
    },
    "chat.send": async ({ params, ws, reply, admission }) => {
      await new TurnTiming().run(() => this.services.chatTurns.acceptChatTurn(ws, reply, ChatSendInputSchema.parse(params), undefined, admission));
    },
    "chat.cancel": ({ params, ws, reply }) => {
      const chat = this.activeChats.get(String(params.chatId));
      const owned = chat?.owner === ws;
      if (owned) chat.controller.abort();
      reply({ cancelled: owned });
    },
    "chat.sessions": ({ params, remote, pairingId, clientOwner, reply }) => {
      const limit = Number(params.limit || 100);
      const botId = typeof params.botId === "string" && params.botId ? params.botId : null;
      const owner = clientOwner();
      const list = params.archived ? daemonDb.listArchivedChatSessions : daemonDb.listChatSessions;
      const policy = remote ? new RemotePolicy(undefined, pairingId) : undefined;
      let sessions = list(limit, botId, owner, policy ? row => policy.chat(row.id) : undefined);
      if (remote) {
        sessions = sessions.map(({ botName: _botName, projectPath: _projectPath, ...session }) => session);
      }
      reply(sessions);
    },
    ...routeGroup(["chat.archiveSession", "chat.restoreSession"], ({ method, params, clientOwner, reply }) => {
      const sessionId = String(params.sessionId || "");
      const chatSession = daemonDb.getChatSession(sessionId);
      if (!chatSession) throw new Error(`会话不存在: ${sessionId}`);
      this.namedAgents.assertOwns(sessionId, clientOwner());
      this.assertChatIdle(sessionId);
      const archived = method === "chat.archiveSession";
      const ok = daemonDb.setChatSessionArchived(sessionId, archived);
      if (ok) {
        historySync.poke();
        if (chatSession.projectPath) this.services.events.emit({ type: "memory.updated" });
      }
      if (chatSession.botId) this.services.events.emit({ type: "chat.session.updated", botId: chatSession.botId, sessionId });
      reply({ sessionId, archived, updated: ok });
    }),
    "chat.history": ({ params, remote, clientOwner, reply }) => {
      const sessionId = String(params.sessionId || "");
      const session = daemonDb.getChatSession(sessionId);
      if (!session) throw new Error(`会话不存在: ${sessionId}`);
      if (session.groupId && (!session.botId || !daemonDb.listGroupMembers(session.groupId).includes(session.botId))) {
        throw new Error("该 Bot 不在这个群聊中");
      }
      const owner = clientOwner();
      this.namedAgents.assertOwns(sessionId, owner);
      const policy = remote ? new RemotePolicy() : undefined;
      const rows = daemonDb.getChatMessages(sessionId, Number(params.limit || 200), owner)
        .filter(row => !policy || !row.taskId || policy.taskId(row.taskId));
      const agentRuns = owner && rows.length ? daemonDb.namedAgentMessages(sessionId, owner, rows[0].id) : undefined;
      const waiting = rows.some((row) => row.taskId) ? this.services.tasks.approvals.pendingTaskIds() : undefined;
      const messages: ChatMessageView[] = rows.map(({ taskId, images, attachmentIds, artifactIds, ...message }) => ({
        ...message,
        agentRun: agentRuns?.get(message.id),
        images: images ?? undefined,
        // New document bytes and metadata stay on this device until the user saves them.
        attachments: remote ? undefined : getAttachmentInfo(attachmentIds),
        artifacts: remote ? undefined : [
          ...(getAttachmentInfo(artifactIds) ?? []),
          ...(taskId ? getAttachmentInfo(daemonDb.listTaskArtifactIds(taskId)) ?? [] : [])
        ],
        task: taskId ? chatTaskView(taskId, waiting) : undefined
      }));
      reply({
        sessionId, messages,
        ...(!remote ? { projectPath: session.projectPath } : {})
      });
    },
    "chat.renameSession": ({ params, clientOwner, reply }) => {
      const title = String(params.title || "").trim();
      if (!title) throw new Error("会话标题不能为空");
      this.namedAgents.assertOwns(String(params.sessionId || ""), clientOwner());
      const ok = daemonDb.renameChatSession(String(params.sessionId || ""), title.slice(0, 60));
      if (!ok) throw new Error("会话不存在");
      historySync.poke();
      reply({ renamed: true });
    },
    "chat.deleteSession": ({ params, clientOwner, reply }) => {
      const sessionId = String(params.sessionId || "");
      this.namedAgents.assertOwns(sessionId, clientOwner());
      this.assertChatIdle(sessionId);
      const existing = daemonDb.getChatSession(sessionId);
      if (existing && !existing.groupId) historySync.recordConversationDelete(sessionId, existing.createdAt);
      const botId = existing?.botId;
      const ok = daemonDb.deleteChatSession(sessionId);
      if (ok) {
        modelPool.clearContextSummaries();
        if (existing?.projectPath) this.services.events.emit({ type: "memory.updated" });
      }
      if (ok && botId) this.services.events.emit({ type: "chat.session.updated", botId, sessionId });
      reply({ deleted: ok });
    },
    "chat.recallMessage": ({ params, clientOwner, reply }) => {
      const sessionId = String(params.sessionId || "");
      if (params.forEdit) throw new Error("请使用新版编辑消息功能，原对话未改动");
      this.namedAgents.assertOwns(sessionId, clientOwner());
      this.assertChatIdle(sessionId);
      const target = ChatTurnTarget.parse(params);
      const existing = daemonDb.getChatSession(sessionId);
      this.chatSessionForTurn(sessionId, existing?.botId ?? undefined);
      const { deleted } = daemonDb.changeChatTurn(target);
      const messageId = target.messageId;
      if (deleted > 0) {
        modelPool.clearContextSummaries();
        historySync.poke();
        if (existing?.botId) this.services.events.emit({ type: "chat.session.updated", botId: existing.botId, sessionId });
        if (existing?.projectPath) this.services.events.emit({ type: "memory.updated" });
      }
      reply({ sessionId, messageId, deleted });
    }
  });
}
