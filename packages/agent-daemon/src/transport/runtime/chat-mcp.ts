import path from "node:path";
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { tool, type CoreTool } from "ai";
import { z } from "zod";
import { daemonDb } from "../../db/sqlite.js";
import { saveBotMcpServer, saveUserMcpServer } from "../../system/bot-mcp.js";
import { BotMcpSession, type McpGrantHandler } from "../../mcp/bot-session.js";
import { mcpGuidance } from "../../mcp/guidance.js";
import {
  detectRequestedMcpPresets,
  MCP_GRANT_PRESETS,
  mcpPresetDetail,
  mcpPresetSaveInput,
  mentionsAnyMcpIntent,
  type McpGrantPreset,
  type McpGrantPresetConfig
} from "../../mcp/presets.js";
import { taskToolRestrictions } from "../../orchestrator/tool-profile.js";
import { historySync } from "../../system/history-sync.js";
import { mcpAccess, mcpBlocker, mcpBlockerReason, mcpReview, mcpSources } from "../mcp-access.js";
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

export interface ChatMcpOptions {
  presets?: Partial<Record<McpGrantPreset, McpGrantPresetConfig>>;
  onBotUpdated?: (botId: string) => void;
  onUserMcpUpdated?: () => void;
}

export interface ChatMcpTurn {
  tools?: Record<string, CoreTool>;
  rule: string;
  close?: () => void;
}

/** Chat and discussion have no task row. Never invent one or broadcast a
 * local command, tool arguments or approval to the rest of the group. */
export class ChatMcp {
  private readonly pending = new Map<string, Pending>();
  private readonly presets: Record<McpGrantPreset, McpGrantPresetConfig>;
  private readonly onBotUpdated?: (botId: string) => void;
  private readonly onUserMcpUpdated?: () => void;

  constructor(private readonly connections: DaemonConnections, options: ChatMcpOptions = {}) {
    this.presets = options.presets ? { ...MCP_GRANT_PRESETS, ...options.presets } : MCP_GRANT_PRESETS;
    this.onBotUpdated = options.onBotUpdated;
    this.onUserMcpUpdated = options.onUserMcpUpdated;
  }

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
        openBrowser: info => {
          this.connections.sendTo(ws, { type: "mcp.oauth.open", serverName: info.serverName, url: info.url, endpoint: info.endpoint });
        },
        onOAuthFinished: info => {
          this.connections.sendTo(ws, { type: "mcp.oauth.closed", serverName: info.serverName, endpoint: info.endpoint });
          this.onUserMcpUpdated?.();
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
    "user.mcp.inspect": async ({ params, ws, clientOwner, reply }) => {
      const owner = clientOwner();
      if (!owner) throw new Error("仅支持本机桌面端");
      if (mcpBlocker()) throw new Error("请先允许 MCP 审批和连接");
      const signal = AbortSignal.timeout(240_000);
      const live = () => !signal.aborted && !mcpBlocker() && this.connections.clients.has(ws) && clientOwner() === owner;
      const session = new BotMcpSession({
        botId: "", taskId: randomUUID(), signal, cwd: process.cwd(),
        servers: mcpSources(undefined, undefined, live).servers,
        approve: async request => {
          const { summary, command } = mcpReview(request);
          return !!command && live() && this.review(ws, owner, "全局 MCP", summary, command, signal);
        },
        openBrowser: info => {
          this.connections.sendTo(ws, { type: "mcp.oauth.open", serverName: info.serverName, url: info.url, endpoint: info.endpoint });
        },
        onOAuthFinished: info => {
          this.connections.sendTo(ws, { type: "mcp.oauth.closed", serverName: info.serverName, endpoint: info.endpoint });
          this.onUserMcpUpdated?.();
        },
        emit: () => {}, record: () => {}
      });
      try {
        const serverId = String(params.id);
        const connect = session.forNode({}, undefined, live, { inspect: true })?.().bot_mcp_connect;
        if (!connect?.execute) throw new Error("未找到可用的全局 MCP 服务");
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

  private review(ws: WebSocket, owner: string, label: string, summary: string, detail: string, signal: AbortSignal,
    kind: "mcp.review" | "mcp.grant" = "mcp.review", extra: Record<string, unknown> = {}) {
    signal.throwIfAborted();
    if (detail.length > 65_536) throw new Error("MCP 请求超出审批展示上限");
    const approvalId = randomUUID();
    const closedType = kind + ".closed";
    return new Promise<boolean>(resolve => {
      const finish = (approved: boolean) => {
        if (!this.pending.delete(approvalId)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        resolve(approved);
        this.connections.sendTo(ws, { type: closedType, approvalId });
      };
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, 120_000);
      timer.unref();
      this.pending.set(approvalId, { ws, owner, finish });
      signal.addEventListener("abort", cancel, { once: true });
      this.connections.sendTo(ws, { type: kind, approvalId, label, summary, detail, ...extra });
    });
  }

  open(turn: Turn): ChatMcpTurn {
    const { owner, botId, groupId, sessionId, projectPath, signal } = turn;
    const contextText = turn.system + "\n" + turn.request;
    const unavailable = (reason?: string) => ({ rule: mcpGuidance(false, contextText, reason) });
    if (!owner || signal.aborted) return unavailable();
    const ws = [...this.connections.clients].find(client => this.connections.agentOwner(client) === owner);
    if (!ws) return unavailable();
    if (!turn.supportsTools) return unavailable("当前选择的模型无法接收平台工具，需切换支持工具调用的模型。");
    const bot = botId ? daemonDb.getBot(botId) : undefined;
    const access = mcpAccess([bot?.expert_id, turn.expertId]);
    const initialProject = sessionId ? daemonDb.getChatSession(sessionId)?.projectPath : undefined;
    if (initialProject && (!projectPath || path.resolve(projectPath) !== path.resolve(initialProject))) return unavailable();

    // Check session/bot/ws liveness separately from mcpBlocker() so settingsGate
    // is actually reached when sandbox, network, or approval policy blocks MCP.
    const sessionLive = () => {
      if (signal.aborted || !access.current() || !this.connections.clients.has(ws) ||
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
    if (!sessionLive()) return unavailable();
    const live = () => !mcpBlocker() && sessionLive();
    const label = [groupId && "群聊 · " + daemonDb.getGroup(groupId)?.name, bot?.name ?? "对话"].filter(Boolean).join(" · ");

    const block = mcpBlocker();
    if (block || taskToolRestrictions(turn.request).noTerminal) {
      return mentionsAnyMcpIntent(contextText)
        ? this.settingsGate(turn, ws, owner, label, signal, mcpBlockerReason(block))
        : unavailable();
    }
    if (access.allowed?.length === 0) {
      return mentionsAnyMcpIntent(contextText)
        ? this.settingsGate(turn, ws, owner, label, signal,
            "当前专家的工具权限未包含 MCP（或专家已停用）；用户需在专家的能力/工具权限中允许 MCP，或为该 Bot 更换专家。")
        : unavailable();
    }

    const sources = mcpSources(botId, projectPath, live);
    const configuredServers = sources.servers();
    const visibleShared = sources.shared.tools().filter(item =>
      (!access.allowed || access.allowed.includes(item.qualifiedId)) &&
      (!access.readOnly || item.annotations?.readOnlyHint === true && item.annotations?.destructiveHint !== true));
    const visibleServer = configuredServers.length > 0 || visibleShared.length > 0;
    const requestedPresets = detectRequestedMcpPresets(contextText, configuredServers, visibleShared);
    const canGrant = requestedPresets.length > 0;

    if (!visibleServer && !canGrant) return unavailable();

    const grant: McpGrantHandler | undefined = canGrant ? async (target, grantSignal) => {
      grantSignal.throwIfAborted();
      if (!live()) return { granted: false, message: "会话或权限已变化，无法申请授权。" };
      const preset = this.presets[target];
      if (!preset) return { granted: false, message: "不支持该 MCP 预设。" };
      const detail = mcpPresetDetail(preset);
      turn.progress?.();
      const approved = await this.review(ws, owner, label, preset.summary, detail, grantSignal, "mcp.grant", { service: target });
      turn.progress?.();
      if (!approved) return { granted: false, message: "用户未授权配置该服务；如需使用可在 Bot 工具或插件中心手动添加。" };
      if (!live()) return { granted: false, message: "会话或 Bot 配置已变化，未能保存服务。" };
      const saved = botId
        ? (() => {
            const currentBot = daemonDb.getBot(botId);
            if (!currentBot?.enabled) return undefined;
            const record = saveBotMcpServer(currentBot, mcpPresetSaveInput(preset, botId));
            this.onBotUpdated?.(botId);
            return record;
          })()
        : (() => {
            const record = saveUserMcpServer(mcpPresetSaveInput(preset));
            this.onUserMcpUpdated?.();
            return record;
          })();
      if (!saved) return { granted: false, message: "Bot 已停用或不存在，未能保存服务。" };
      return { granted: true, serverId: saved.id, serverName: saved.name };
    } : undefined;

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
      openBrowser: info => {
        turn.progress?.();
        this.connections.sendTo(ws, { type: "mcp.oauth.open", serverName: info.serverName, url: info.url, endpoint: info.endpoint });
      },
      onOAuthFinished: info => {
        turn.progress?.();
        this.connections.sendTo(ws, { type: "mcp.oauth.closed", serverName: info.serverName, endpoint: info.endpoint });
        this.onUserMcpUpdated?.();
      },
      record: () => {}, // Chat turns have no task statistics row.
      emit: event => {
        turn.progress?.();
        this.connections.sendTo(ws, { type: "mcp.progress", id: turn.id, label,
          serverName: event.serverName, toolName: event.toolName, phase: event.phase });
      }
    });
    const tools = session.forNode({ nodeId: turn.id }, access.allowed, live, {
      fixed: true, readOnly: access.readOnly, grant, grantTargets: requestedPresets
    })?.();
    if (!tools) {
      session.close();
      return unavailable();
    }
    return {
      tools,
      rule: mcpGuidance(visibleServer, contextText, undefined, { canGrant, grantTargets: requestedPresets }),
      close: session.close
    };
  }

  /** Settings and role restrictions can only be lifted by the local user.
   * Expose a tool that surfaces a settings entry instead of only failing. */
  private settingsGate(turn: Turn, ws: WebSocket, _owner: string, label: string, signal: AbortSignal, reason: string): ChatMcpTurn {
    const request = tool({
      description: "当 MCP 工具因审批策略、沙箱、网络或专家权限不可用时调用：向用户显示当前限制和设置入口。",
      parameters: z.object({}).strict(),
      execute: async () => {
        signal.throwIfAborted();
        this.connections.sendTo(ws, { type: "mcp.settings", approvalId: randomUUID(), label,
          summary: "需要调整设置后才能在对话中使用 MCP", detail: reason });
        return { requested: true, reason, message: "已向用户显示设置入口；在用户调整设置并重试前不要声称已执行 MCP 操作。" };
      }
    });
    return {
      tools: { request_mcp_access: request },
      rule: mcpGuidance(false, turn.system + "\n" + turn.request, reason, { canRequestSettings: true })
    };
  }
}
