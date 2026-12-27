import path from "node:path";
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type { CoreTool } from "ai";
import { daemonDb } from "../../db/sqlite.js";
import { BotMcpSession } from "../../mcp/bot-session.js";
import { mcpGuidance } from "../../mcp/guidance.js";
import { taskToolRestrictions } from "../../orchestrator/tool-profile.js";
import { historySync } from "../../system/history-sync.js";
import { mcpAccess, mcpBlocker, mcpReview, mcpSources } from "../mcp-access.js";
import type { RpcRoutes } from "../rpc/context.js";
import type { DaemonConnections } from "./connections.js";

interface Turn {
  id: string;
  owner?: string;
  signal: AbortSignal;
  sessionId?: string;
  groupId?: string;
  botId?: string;
  expertId?: string;
  projectPath?: string;
  request: string;
  system: string;
  supportsTools: boolean;
  progress?: () => void;
}

type Pending = { ws: WebSocket; owner: string; finish: (approved: boolean) => void };

export interface ChatMcpTurn {
  tools?: Record<string, CoreTool>;
  rule: string;
  close?: () => void;
}

/** Chat and discussion have no task row. Never invent one or broadcast a
 * local command, tool arguments or approval to the rest of the group. */
export class ChatMcp {
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly connections: DaemonConnections) {}

  readonly routes: RpcRoutes = {
    "bot.mcp.inspect": async ({ params, ws, clientOwner, reply }) => {
      const owner = clientOwner();
      if (!owner) throw new Error("仅支持本机桌面端");
      const bot = daemonDb.getBot(String(params.botId));
      if (!bot?.enabled || mcpBlocker()) throw new Error("请先启用 Bot 并允许 MCP 审批和连接");
      const signal = AbortSignal.timeout(240_000);
      const access = mcpAccess([bot.expert_id]);
      const live = () => {
        const current = daemonDb.getBot(bot.id);
        return !!current?.enabled && !signal.aborted && !mcpBlocker() && this.connections.clients.has(ws) &&
          clientOwner() === owner && access.current() && current.expert_id === bot.expert_id &&
          current.project_path === bot.project_path && current.directory === bot.directory;
      };
      const session = new BotMcpSession({
        botId: bot.id, taskId: randomUUID(), signal, cwd: bot.project_path ?? bot.directory,
        servers: mcpSources(bot.id, bot.project_path ?? undefined, live).servers,
        approve: async request => {
          const { summary, command } = mcpReview(request);
          return !!command && live() && this.review(ws, owner, bot.name, summary, command, signal);
        },
        emit: () => {}, record: () => {}
      });
      try {
        const serverId = String(params.id);
        const connect = session.forNode({}, access.allowed, live, { readOnly: access.readOnly, inspect: true })?.().bot_mcp_connect;
        if (!connect?.execute) throw new Error("未找到当前专家可用的 MCP 服务");
        const result = await connect.execute({ serverId }, { toolCallId: "inspect", messages: [], abortSignal: signal });
        if (result.error) throw new Error(result.error);
        reply({ count: result.total, tools: result.loaded });
      } finally {
        session.close();
      }
    },
    "bot.mcp.resolve": ({ params, ws, clientOwner, reply }) => {
      const pending = this.pending.get(String(params.approvalId));
      if (!pending || pending.ws !== ws || pending.owner !== clientOwner()) return reply({ resolved: false });
      pending.finish(params.approved === true);
      reply({ resolved: true });
    }
  };

  disconnect(ws: WebSocket) {
    for (const item of this.pending.values()) if (item.ws === ws) item.finish(false);
  }

  private review(ws: WebSocket, owner: string, label: string, summary: string, detail: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (detail.length > 65_536) throw new Error("MCP 请求超出审批展示上限");
    const approvalId = randomUUID();
    return new Promise<boolean>(resolve => {
      const finish = (approved: boolean) => {
        if (!this.pending.delete(approvalId)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        resolve(approved);
        this.connections.sendTo(ws, { type: "mcp.review.closed", approvalId });
      };
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, 120_000);
      timer.unref();
      this.pending.set(approvalId, { ws, owner, finish });
      signal.addEventListener("abort", cancel, { once: true });
      this.connections.sendTo(ws, { type: "mcp.review", approvalId, label, summary, detail });
    });
  }

  open(turn: Turn): ChatMcpTurn {
    const { owner, botId, groupId, sessionId, projectPath, signal } = turn;
    const unavailable = (reason?: string) => ({ rule: mcpGuidance(false, turn.system + "\n" + turn.request, reason) });
    if (!owner || signal.aborted) return unavailable();
    const ws = [...this.connections.clients].find(client => this.connections.agentOwner(client) === owner);
    if (!ws) return unavailable();
    const block = mcpBlocker();
    if (block === "never") return unavailable("审批策略为「从不询问」，需要审批的服务已禁用。");
    if (block || taskToolRestrictions(turn.request).noTerminal) return unavailable("当前沙箱或本轮操作限制不允许调用。");
    if (!turn.supportsTools) return unavailable("当前选择的模型无法接收平台工具，需切换支持工具调用的模型。");
    const bot = botId ? daemonDb.getBot(botId) : undefined;
    const access = mcpAccess([bot?.expert_id, turn.expertId]);
    const initialProject = sessionId ? daemonDb.getChatSession(sessionId)?.projectPath : undefined;
    if (initialProject && (!projectPath || path.resolve(projectPath) !== path.resolve(initialProject))) return unavailable();
    const live = () => {
      if (signal.aborted || mcpBlocker() || !access.current() || !this.connections.clients.has(ws) ||
          this.connections.agentOwner(ws) !== owner || !this.connections.isAuthed(ws)) return false;
      if (botId) {
        const current = daemonDb.getBot(botId);
        if (!current?.enabled || current.expert_id !== bot?.expert_id || current.project_path !== bot.project_path) return false;
      }
      if (groupId) return !!botId && daemonDb.getGroup(groupId)?.project_path === projectPath &&
        daemonDb.listGroupMembers(groupId).includes(botId);
      const session = sessionId && daemonDb.getChatSession(sessionId);
      return !!session && !session.archivedAt && !session.groupId && session.projectPath === initialProject &&
        historySync.canUseConversation(session.id, session.createdAt);
    };
    if (!live()) return unavailable();
    const sources = mcpSources(botId, projectPath, live);
    const label = [groupId && "群聊 · " + daemonDb.getGroup(groupId)?.name, bot?.name ?? "对话"].filter(Boolean).join(" · ");
    const session = new BotMcpSession({
      taskId: turn.id, botId: botId ?? "", signal, cwd: projectPath ?? bot?.directory ?? process.cwd(), ...sources,
      approve: async request => {
        if (!live()) return false;
        const { command, summary } = mcpReview(request);
        turn.progress?.();
        const result = await this.review(ws, owner, label, summary, command ?? JSON.stringify(request.args, null, 2),
          request.abortSignal ?? signal);
        turn.progress?.();
        return result && live();
      },
      record: () => {}, // Chat turns have no task statistics row.
      emit: event => {
        turn.progress?.();
        this.connections.sendTo(ws, { type: "mcp.progress", id: turn.id, label,
          serverName: event.serverName, toolName: event.toolName, phase: event.phase });
      }
    });
    const tools = session.forNode({ nodeId: turn.id }, access.allowed, live, { fixed: true, readOnly: access.readOnly })?.();
    if (!tools?.bot_mcp_connect) {
      session.close();
      return unavailable();
    }
    return { tools, rule: mcpGuidance(true, ""), close: session.close };
  }
}
