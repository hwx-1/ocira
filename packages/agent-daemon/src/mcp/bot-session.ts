import { tool, type CoreTool } from "ai";
import { z } from "zod";
import type { BotMcpServerConfig } from "@myagent/protocol-sdk";
import { DynamicToolRegistry } from "../tools/dynamic-registry.js";
import { McpManager, sourceToken } from "./registry.js";
import { mcpDynamicTool } from "./dynamic-tool.js";
import type { McpApprovalHandler, McpToolDescriptor, McpToolEventSink, ToolTrace } from "./types.js";

interface SessionOptions {
  botId: string;
  taskId: string;
  signal: AbortSignal;
  cwd: string;
  servers: () => BotMcpServerConfig[];
  approve: McpApprovalHandler;
  emit: McpToolEventSink;
  record: (taskId: string, name: string) => void;
}

const pageSize = 4;

/** Owned by one live desktop attempt. A model selects a configured server by
 * ID, never a command, path or URL. A connection never enters the global catalog. */
export class BotMcpSession {
  private readonly manager: McpManager;
  private readonly starting = new Map<string, Promise<McpToolDescriptor[]>>();
  private readonly configs = new Map<string, BotMcpServerConfig>();
  private closed = false;

  constructor(private readonly options: SessionOptions) {
    this.manager = new McpManager(async request => {
      const config = this.configs.get(request.pluginId);
      if (!config) return false;
      this.check(config);
      const decision = await options.approve(request);
      this.check(config);
      return decision;
    }, undefined, undefined, options.emit);
    options.signal.addEventListener("abort", this.close, { once: true });
  }

  readonly close = () => {
    if (this.closed) return;
    this.closed = true;
    this.options.signal.removeEventListener("abort", this.close);
    for (const id of this.manager.serverIds()) this.manager.stopServer(id);
    this.configs.clear();
  };

  private pluginId(server: BotMcpServerConfig) {
    return "bot/" + this.options.botId + "/" + server.id;
  }

  private check(server: BotMcpServerConfig) {
    this.options.signal.throwIfAborted();
    const current = this.options.servers().find(item => item.id === server.id);
    if (this.closed || !current || JSON.stringify(server) !== JSON.stringify(current)) {
      this.manager.stopServer(this.pluginId(server));
      throw new Error("Bot MCP 配置或任务权限已变化，请重新选择服务");
    }
  }

  private async connect(server: BotMcpServerConfig, trace: ToolTrace, signal: AbortSignal) {
    this.check(server);
    const pluginId = this.pluginId(server);
    const existing = this.configs.get(pluginId);
    if (existing && this.manager.status(pluginId)?.running) {
      this.check(existing);
      return this.manager.listTools(pluginId);
    }
    const pending = this.starting.get(pluginId);
    if (pending) return pending;
    const start = this.start(server, pluginId, trace, signal);
    this.starting.set(pluginId, start);
    try {
      return await start;
    } finally {
      this.starting.delete(pluginId);
    }
  }

  private async start(server: BotMcpServerConfig, pluginId: string, trace: ToolTrace, signal: AbortSignal) {
    signal.throwIfAborted();
    const command = server.command!;
    const args = server.args ?? [];
    const cwd = this.options.cwd;
    const decision = await this.options.approve({
      ...trace, taskId: this.options.taskId, pluginId, serverName: server.name, toolName: "initialize",
      startProcess: { command, args, cwd }, args: {}, riskLevel: "high", readOnly: false, abortSignal: signal
    });
    signal.throwIfAborted();
    if (!(typeof decision === "boolean" ? decision : decision.approved)) throw new Error("未获准启动 Bot MCP 服务");
    this.check(server);
    const stop = () => this.manager.stopServer(pluginId);
    signal.addEventListener("abort", stop, { once: true });
    try {
      const descriptors = await this.manager.startServer({ pluginId, name: server.name, command, args, cwd });
      signal.throwIfAborted();
      this.check(server);
      this.configs.set(pluginId, server);
      return descriptors;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  /** Selection and expert permissions are per node, even for a shared connection. */
  forNode(trace: ToolTrace, allowed: readonly string[] | undefined, permitted: () => boolean) {
    const servers = this.options.servers().filter(server => {
      const prefix = "mcp:" + sourceToken(this.pluginId(server)) + ":";
      return !allowed || allowed.some(id => id.startsWith(prefix));
    });
    if (!servers.length) return;
    let selected: Record<string, CoreTool> = {};
    const assertAllowed = () => {
      if (this.closed || !permitted()) throw new Error("当前任务已停用 Bot MCP");
    };
    const connect = tool({
      description: "按需连接本轮 Bot 的本地 MCP 服务，首次启动需要用户确认。每页加载最多 4 个工具，下一步可调用。服务 id 与名称 " +
        JSON.stringify(servers.map(s => [s.id, s.name])),
      parameters: z.object({ serverId: z.string(), offset: z.number().int().min(0).optional() }).strict(),
      execute: async ({ serverId, offset = 0 }, context) => {
        assertAllowed();
        const server = servers.find(s => s.id === serverId);
        if (!server) return { error: "服务不可用" };
        const signal = context.abortSignal ? AbortSignal.any([this.options.signal, context.abortSignal]) : this.options.signal;
        const list = await this.connect(server, { ...trace, toolCallId: context.toolCallId }, signal);
        signal.throwIfAborted();
        assertAllowed();
        this.check(server);
        const visible = list.filter(item => !allowed || allowed.includes(item.qualifiedId));
        const registry = new DynamicToolRegistry();
        for (const descriptor of visible.slice(offset, offset + pageSize)) {
          registry.register(mcpDynamicTool(this.manager, descriptor, (id, name) => {
            assertAllowed();
            this.check(server);
            this.options.record(id, name);
          }));
        }
        selected = registry.toCoreTools(this.options.taskId, this.options.signal, trace);
        return { loaded: Object.keys(selected), nextOffset: offset + pageSize < visible.length ? offset + pageSize : null };
      }
    });
    return (): Record<string, CoreTool> => this.closed || !permitted() ? {} : { bot_mcp_connect: connect, ...selected };
  }
}
