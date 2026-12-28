import path from "node:path";
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { tool, type CoreTool } from "ai";
import { z } from "zod";
import { daemonDb } from "../../db/sqlite.js";
import { saveBotMcpServer } from "../../system/bot-mcp.js";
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

// Servers a chat turn may ask the local user to add. Only fixed, reviewed presets
// are granted; the model can never supply a command, URL or credential.
const GRANT_PRESETS = {
  "figma-remote": {
    name: "Figma", transport: "stdio" as const, command: "npx",
    args: ["-y", "mcp-remote@0.1.38", "https://mcp.figma.com/mcp"],
    summary: "添加 Figma 远程 MCP（支持 use_figma 写入画布，首次使用需在浏览器登录）"
  },
  "figma-desktop": {
    name: "Figma Desktop", transport: "http" as const, url: "http://127.0.0.1:3845/mcp",
    summary: "添加 Figma 桌面端 MCP（只读，需要本机 Figma 已开启桌面服务）"
  }
} as const;
type GrantPreset = keyof typeof GRANT_PRESETS;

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
    const unavailable = (reason?: string) => ({ rule: mcpGuidance(false, turn.system + "\n" + turn.request, reason) });
    if (!owner || signal.aborted) return unavailable();
    const ws = [...this.connections.clients].find(client => this.connections.agentOwner(client) === owner);
    if (!ws) return unavailable();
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
    const label = [groupId && "群聊 · " + daemonDb.getGroup(groupId)?.name, bot?.name ?? "对话"].filter(Boolean).join(" · ");

    // Mounting is deferred so an approved access request can enable the very
    // same turn with a fresh session bound to the newly saved server.
    const mount = (): { tools: Record<string, CoreTool>; close: () => void } | undefined => {
      const sources = mcpSources(botId, projectPath, live);
      const current = mcpAccess([bot?.expert_id, turn.expertId]);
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
      const tools = session.forNode({ nodeId: turn.id }, current.allowed, live, { fixed: true, readOnly: current.readOnly })?.();
      if (!tools?.bot_mcp_connect) {
        session.close();
        return undefined;
      }
      return { tools, close: session.close };
    };

    const block = mcpBlocker();
    if (block || taskToolRestrictions(turn.request).noTerminal) {
      const reason = block === "never" ? "审批策略为「从不询问」，需要审批的 MCP 服务已禁用；用户需在设置的审批策略中改为「按风险」或「全部询问」。"
        : block === "read-only" ? "当前沙箱为只读模式，无法连接 MCP；用户需在设置中允许写入。"
        : block === "offline" ? "当前网络策略禁止 MCP 连接；用户需在设置中放行网络。"
        : "当前沙箱或本轮操作限制不允许调用 MCP。";
      return this.settingsGate(turn, ws, owner, label, signal, reason);
    }
    if (access.allowed?.length === 0) {
      return this.settingsGate(turn, ws, owner, label, signal,
        "当前专家的工具权限未包含 MCP（或专家已停用）；用户需在专家的能力/工具权限中允许 MCP，或为该 Bot 更换专家。");
    }
    const sources = mcpSources(botId, projectPath, live);
    const visibleServer = sources.servers().length > 0 || sources.shared.tools().some(item =>
      (!access.allowed || access.allowed.includes(item.qualifiedId)) &&
      (!access.readOnly || item.annotations?.readOnlyHint === true && item.annotations?.destructiveHint !== true));
    if (!visibleServer) {
      return botId ? this.installGate(turn, ws, owner, label, signal, mount) : unavailable();
    }
    const mounted = mount();
    if (!mounted) return unavailable();
    return { tools: mounted.tools, rule: mcpGuidance(true, ""), close: mounted.close };
  }

  /** Settings and role restrictions can only be lifted by the local user.
   * Expose a tool that surfaces a settings entry instead of only failing. */
  private settingsGate(turn: Turn, ws: WebSocket, owner: string, label: string, signal: AbortSignal, reason: string): ChatMcpTurn {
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
      rule: mcpGuidance(false, turn.system + "\n" + turn.request,
        reason + "可调用 request_mcp_access 向用户显示设置入口；用户调整前不得声称已执行。")
    };
  }

  /** No MCP server exists yet. Let the model ask for a fixed Figma preset;
   * approval saves it and mounts the tools in this same turn. */
  private installGate(turn: Turn, ws: WebSocket, owner: string, label: string, signal: AbortSignal,
    mount: () => { tools: Record<string, CoreTool>; close: () => void } | undefined): ChatMcpTurn {
    const { botId } = turn;
    let active: { tools: Record<string, CoreTool>; close: () => void } | undefined;
    const ensure = () => {
      if (!active) active = mount();
      return active?.tools;
    };
    const request = tool({
      description: "当本轮任务需要 Figma 设计/画布操作但当前 Bot 尚未配置对应 MCP 时调用，向用户申请授权。" +
        "target 只能是 figma-remote（可写入画布，首次需浏览器登录）或 figma-desktop（只读本机 Figma 桌面端）。" +
        "用户同意后服务会自动添加，随后用 bot_mcp_connect 连接。",
      parameters: z.object({ target: z.enum(["figma-remote", "figma-desktop"]) }).strict(),
      execute: async ({ target }) => {
        signal.throwIfAborted();
        if (!botId || !daemonDb.getBot(botId)?.enabled) return { granted: false, message: "Bot 已停用或配置已变化，无法申请授权。" };
        const preset = GRANT_PRESETS[target];
        const detail = "command" in preset ? JSON.stringify([preset.command, ...preset.args]) : preset.url;
        const approved = await this.review(ws, owner, label, preset.summary, detail, signal, "mcp.grant", { service: target });
        if (!approved) return { granted: false, message: "用户未授权添加该服务；向用户说明需要时可在 Bot 工具设置中手动添加。" };
        const bot = daemonDb.getBot(botId);
        if (!bot) return { granted: false, message: "Bot 已不存在。" };
        saveBotMcpServer(bot, { botId, name: preset.name, transport: preset.transport,
          ...("command" in preset ? { command: preset.command, args: [...preset.args] } : { url: preset.url }), enabled: true });
        const tools = ensure();
        return tools?.bot_mcp_connect
          ? { granted: true, message: "已获授权并添加服务。下一步调用 bot_mcp_connect 连接并按返回定义调用工具。" }
          : { granted: false, message: "服务已保存，但当前仍无法启用 MCP；向用户说明需要检查设置。" };
      }
    });
    const connect = tool({
      description: "连接已授权的 MCP 服务并加载工具；需先获得用户授权。",
      parameters: z.object({ serverId: z.string(), query: z.string().max(128).optional(), offset: z.number().int().min(0).optional() }).strict(),
      execute: async (args, context) => {
        const entry = ensure()?.bot_mcp_connect?.execute;
        if (!entry) return { error: "尚未获得 MCP 授权，请先调用 request_mcp_access。" };
        return entry(args as never, context);
      }
    });
    const call = tool({
      description: "执行 bot_mcp_connect 返回的当前页工具；需先获得用户授权。",
      parameters: z.object({ serverId: z.string(), name: z.string(), args: z.record(z.unknown()) }).strict(),
      execute: async (args, context) => {
        const entry = ensure()?.bot_mcp_call?.execute;
        if (!entry) return { error: "尚未获得 MCP 授权，请先调用 request_mcp_access。" };
        return entry(args as never, context);
      }
    });
    return {
      tools: { request_mcp_access: request, bot_mcp_connect: connect, bot_mcp_call: call },
      rule: mcpGuidance(false, turn.system + "\n" + turn.request,
        "当前 Bot 尚未配置 Figma MCP；如任务需要 Figma 或设计服务，调用 request_mcp_access 申请授权。"),
      close: () => active?.close()
    };
  }
}
