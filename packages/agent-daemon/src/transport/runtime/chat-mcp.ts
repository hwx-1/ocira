import path from "node:path";
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { tool, type CoreTool } from "ai";
import { z } from "zod";
import {
  figmaConnectionKind,
  findMainstreamMcpById,
  matchMainstreamMcpServer,
  mcpCatalogSaveInput
} from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { listUserMcpServers, saveBotMcpServer, saveUserMcpServer } from "../../system/bot-mcp.js";
import { BotMcpSession, type McpGrantHandler } from "../../mcp/bot-session.js";
import { getMcpAuthStatus, mcpAuthKey } from "../../mcp/oauth-store.js";
import { clearUserMcpStatus, getUserMcpStatus, setUserMcpStatus } from "../../mcp/user-mcp-status.js";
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
import { decideApproval } from "../../sandbox/policy.js";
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
      if (!bot?.enabled) throw new Error("请先启用 Bot");
      const block = mcpBlocker();
      if (block) throw new Error(mcpBlockerReason(block));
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
      const block = mcpBlocker();
      if (block) throw new Error(mcpBlockerReason(block));
      const signal = AbortSignal.timeout(240_000);
      const serverId = String(params.id);
      if (!listUserMcpServers().some(row => row.id === serverId && row.enabled)) throw new Error("请先启用 MCP 服务");
      const ticket = setUserMcpStatus(serverId, { state: "connecting", updatedAt: Date.now() });
      const live = () => getUserMcpStatus(serverId) === ticket && !signal.aborted && !mcpBlocker() &&
        this.connections.clients.has(ws) && clientOwner() === owner;
      this.onUserMcpUpdated?.();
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
        const connect = session.forNode({}, undefined, live, { inspect: true })?.().bot_mcp_connect;
        if (!connect?.execute) throw new Error("未找到可用的全局 MCP 服务");
        const result = await connect.execute({ serverId }, { toolCallId: "inspect", messages: [], abortSignal: signal });
        if (result.error) throw new Error(result.error);
        if (!live()) throw new Error("服务状态已变化，请重新检查");
        setUserMcpStatus(serverId, { state: "connected", toolCount: result.total, tools: result.loaded, updatedAt: Date.now() });
        this.onUserMcpUpdated?.();
        reply({ count: result.total, tools: result.loaded });
      } catch (err) {
        if (getUserMcpStatus(serverId) === ticket) setUserMcpStatus(serverId, {
          state: "error",
          lastError: err instanceof Error ? err.message : String(err),
          updatedAt: Date.now()
        });
        this.onUserMcpUpdated?.();
        throw err;
      } finally {
        session.close();
      }
    },
    "user.mcp.connect": async ({ params, ws, clientOwner, reply }) => {
      const owner = clientOwner();
      if (!owner) throw new Error("仅支持本机桌面端");
      const block = mcpBlocker();
      if (block) throw new Error(mcpBlockerReason(block));

      const rawId = typeof params.id === "string" && params.id.trim() ? params.id.trim() : undefined;
      const rawPresetId = typeof params.presetId === "string" && params.presetId.trim() ? params.presetId.trim() : undefined;
      const preset = rawPresetId ? findMainstreamMcpById(rawPresetId) : undefined;
      if (rawPresetId && !preset) throw new Error("未找到对应的主流 MCP 预设");

      const existingServers = listUserMcpServers();
      let existing = rawId ? existingServers.find((item) => item.id === rawId) : undefined;
      if (rawId && !existing) throw new Error("服务已移除，请刷新列表");
      const switching = params.switchFigma === true;
      if (switching) {
        if (!existing || !figmaConnectionKind(existing) || !preset || !figmaConnectionKind(preset) ||
            !existing.enabled || params.previousUrl !== existing.url || params.previousUpdatedAt !== existing.updatedAt) {
          throw new Error("连接配置已变化，请重新打开 Figma 设置");
        }
        if (existingServers.some(row => row.id !== rawId && figmaConnectionKind(row) === preset.id)) {
          throw new Error("已配置此连接方式，请直接管理已有服务");
        }
      }
      if (!existing && preset) {
        existing = existingServers.find(
          (item) => matchMainstreamMcpServer({ name: item.name, url: item.url, args: item.args })?.id === preset.id
        );
      }
      if (!existing && !preset) throw new Error("未找到对应的全局 MCP 服务");

      const resolvedPreset =
        preset ?? (existing ? matchMainstreamMcpServer({ name: existing.name, url: existing.url, args: existing.args }) : undefined);
      const targetTransport = switching ? "http" : existing?.transport ?? resolvedPreset!.transport;
      const targetUrl = switching ? preset!.url! : existing?.url ?? resolvedPreset?.url ?? null;
      if (preset && !switching && !rawId && existing && figmaConnectionKind(preset) &&
          figmaConnectionKind(existing) !== preset.id) throw new Error("同名服务的地址不同，请核对设置后手动连接");

      // Pre-flight credentials check for token/env-required MCP presets before persisting or spawning.
      const preflightAuthKey =
        targetTransport === "http" && targetUrl
          ? mcpAuthKey({ url: targetUrl })
          : existing
            ? mcpAuthKey({ serverId: existing.id })
            : undefined;
      const preflightAuth = preflightAuthKey ? getMcpAuthStatus(preflightAuthKey) : undefined;
      if (resolvedPreset?.authMode === "credentials" && params.forceConnect !== true) {
        const hasCred = targetTransport === "http"
          ? Boolean(preflightAuth?.hasBearerToken || preflightAuth?.hasOAuthToken)
          : Boolean(preflightAuth?.envKeys.length);
        if (!hasCred) {
          reply({
            server: existing ?? null,
            connected: false,
            needsCredentials: true,
            presetId: resolvedPreset.id,
            auth: preflightAuth
          });
          return;
        }
      }

      if (targetTransport === "stdio" && params.confirmed !== true) {
        throw new Error("请先确认启动本机 MCP 命令");
      }

      // Persist or re-enable server automatically on desktop toggle-on.
      let server = existing
        ? existing.enabled
          ? existing
          : saveUserMcpServer({
              id: existing.id,
              name: existing.name,
              transport: existing.transport,
              command: existing.command,
              args: existing.args,
              url: existing.url,
              enabled: true,
              description: existing.description
            })
        : saveUserMcpServer(mcpCatalogSaveInput(resolvedPreset!));

      // Probe a switch against an in-memory candidate. A failed probe leaves the
      // previous configuration and the remote credentials in their original scopes.
      const candidate = switching ? { ...server, url: targetUrl, description: preset!.descriptionZh } : undefined;
      const prior = getUserMcpStatus(server.id);
      const ticket = setUserMcpStatus(server.id, { state: "connecting", updatedAt: Date.now() });
      const signal = AbortSignal.timeout(240_000);
      const live = () => getUserMcpStatus(server.id) === ticket && !signal.aborted && !mcpBlocker() &&
        this.connections.clients.has(ws) && clientOwner() === owner;
      const sources = mcpSources(undefined, undefined, live);
      const servers = () => candidate
        ? sources.servers().flatMap(row => row.id === server.id && row.url === server.url &&
          row.updatedAt === server.updatedAt ? [candidate] : [])
        : sources.servers();
      this.onUserMcpUpdated?.();
      const session = new BotMcpSession({
        botId: "", taskId: randomUUID(), signal, cwd: process.cwd(), servers,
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
        // The local desktop user explicitly toggled this MCP service on in Plugin Center;
        // pre-approve the initial initialize + tools/list handshake so OAuth 2.1 opens
        // immediately in the browser without a redundant confirmation modal.
        const connect = session.forNode({}, undefined, live, { inspect: true, preapproved: true })?.().bot_mcp_connect;
        if (!connect?.execute) throw new Error("未找到可用的全局 MCP 服务");
        const result = await connect.execute({ serverId: server.id }, { toolCallId: "connect", messages: [], abortSignal: signal });
        if (result.error) throw new Error(result.error);
        if (!live()) throw new Error("服务状态已变化，请重新检查");
        if (candidate) {
          if (!servers().length || listUserMcpServers().some(row => row.id !== server.id && figmaConnectionKind(row) === preset!.id)) {
            throw new Error("连接配置已变化，请刷新列表");
          }
          if (!result.total) throw new Error("未发现可用的 Figma 工具，原连接已保留");
          if (server.url !== candidate.url) server = saveUserMcpServer(candidate);
        }
        const status = setUserMcpStatus(server.id, {
          state: "connected",
          toolCount: result.total,
          tools: result.loaded,
          updatedAt: Date.now()
        });
        const authKey = server.transport === "http" && server.url
          ? mcpAuthKey({ url: server.url })
          : mcpAuthKey({ serverId: server.id });
        this.onUserMcpUpdated?.();
        reply({
          server,
          connected: true,
          count: result.total,
          tools: result.loaded,
          status,
          auth: getMcpAuthStatus(authKey)
        });
      } catch (err) {
        if (getUserMcpStatus(server.id) === ticket) {
          if (candidate && candidate.url !== server.url) {
            if (prior && prior.state !== "connecting") setUserMcpStatus(server.id, prior);
            else clearUserMcpStatus(server.id);
          } else setUserMcpStatus(server.id, {
            state: "error",
            lastError: err instanceof Error ? err.message : String(err),
            updatedAt: Date.now()
          });
        }
        this.onUserMcpUpdated?.();
        throw err;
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
    // is actually reached when sandbox or network policy blocks MCP.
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
      const outcome = decideApproval({ actionType: "mcp.tool", mcpOperation: "grant" });
      if (outcome.decision === "deny") return { granted: false, message: outcome.reason };
      const detail = mcpPresetDetail(preset);
      const approved = outcome.decision === "allow"
        ? true
        : await (async () => {
            turn.progress?.();
            const result = await this.review(ws, owner, label, preset.summary, detail, grantSignal, "mcp.grant", { service: target });
            turn.progress?.();
            return result;
          })();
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
        const outcome = decideApproval({
          actionType: "mcp.tool",
          readOnlyMcp: request.readOnly,
          mcpOperation: request.phase === "connect" ? "connect" : "tool"
        });
        if (outcome.decision === "deny") return { approved: false, reason: outcome.reason };
        if (outcome.decision === "allow") return live();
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
      description: "当 MCP 工具因沙箱、网络或专家权限不可用时调用：向用户显示当前限制和设置入口。",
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
