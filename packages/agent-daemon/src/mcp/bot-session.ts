import { tool, type CoreTool } from "ai";
import { z } from "zod";
import type { BotMcpServerConfig } from "@myagent/protocol-sdk";
import { DynamicToolRegistry } from "../tools/dynamic-registry.js";
import { McpManager, sourceToken } from "./registry.js";
import { MCP_PAGE_SIZE, McpToolPages } from "./tool-pages.js";
import { mcpDynamicTool } from "./dynamic-tool.js";
import type { McpApprovalHandler, McpToolDescriptor, McpToolEventSink, ToolTrace } from "./types.js";

interface SessionOptions {
  botId: string;
  taskId: string;
  signal: AbortSignal;
  cwd: string;
  servers: () => BotMcpServerConfig[];
  shared?: { manager: McpManager; tools: () => McpToolDescriptor[] };
  approve: McpApprovalHandler;
  emit: McpToolEventSink;
  record: (taskId: string, name: string) => void;
}

// SDK chat loops abort on thrown tool errors. Preserve cancellation but keep
// local paths, service errors and subprocess stderr out of model transcripts.
function chatTool(entry: CoreTool): CoreTool {
  return { ...entry, execute: async (args, context) => {
    try {
      return await entry.execute!(args, context);
    } catch (error) {
      context.abortSignal?.throwIfAborted();
      const message = error instanceof Error ? error.message : "";
      const reason = /未获准|拒绝/.test(message) ? "本次请求未获准"
        : /已变化|停用/.test(message) ? "服务配置或权限已变更"
        : /429|402|quota|rate[- ]?limit|额度|配额|超限/i.test(message) ? "服务配额或调用额度已用完（429/Quota）"
        : /OAuth|需要授权|401|403|unauthorized/i.test(message) ? "服务尚未完成授权"
        : /超时|timed out/i.test(message) ? "服务请求超时"
        : "服务不可用，请在 MCP 工具设置中测试连接";
      return { isError: true, error: "MCP " + reason + "。停止重试，向用户说明或按自动降级指引处理。" };
    }
  } };
}

/** Owned by one live desktop attempt. A model selects a configured server by
 * ID, never a command, path or URL. A connection never enters the global catalog. */
export class BotMcpSession {
  private readonly manager = new McpManager();
  private readonly lifetime = new AbortController();
  private readonly starting = new Map<string, Promise<McpToolDescriptor[]>>();
  private readonly configs = new Map<string, BotMcpServerConfig>();
  private closed = false;

  constructor(private readonly options: SessionOptions) {
    options.signal.addEventListener("abort", this.close, { once: true });
  }

  readonly close = () => {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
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

  private async connect(server: BotMcpServerConfig, trace: ToolTrace, signal: AbortSignal, check: () => void) {
    this.check(server);
    const pluginId = this.pluginId(server);
    const existing = this.configs.get(pluginId);
    if (existing && this.manager.status(pluginId)?.running) {
      this.check(existing);
      return this.manager.listTools(pluginId);
    }
    const pending = this.starting.get(pluginId);
    if (pending) return pending;
    const start = this.start(server, pluginId, trace, signal, check);
    this.starting.set(pluginId, start);
    try {
      return await start;
    } finally {
      this.starting.delete(pluginId);
    }
  }

  private async start(server: BotMcpServerConfig, pluginId: string, trace: ToolTrace, signal: AbortSignal, check: () => void) {
    signal.throwIfAborted();
    const startProcess = server.transport === "stdio"
      ? { command: server.command!, args: server.args ?? [], cwd: this.options.cwd } : undefined;
    const endpoint = server.transport === "http" ? server.url! : undefined;
    const decision = await this.options.approve({
      ...trace, taskId: this.options.taskId, pluginId, serverName: server.name, toolName: "initialize",
      startProcess, endpoint, args: {}, riskLevel: "high", readOnly: false, abortSignal: signal
    });
    signal.throwIfAborted();
    if (!(typeof decision === "boolean" ? decision : decision.approved)) throw new Error("未获准连接 Bot MCP 服务");
    this.check(server);
    check();
    const stop = () => this.manager.stopServer(pluginId);
    signal.addEventListener("abort", stop, { once: true });
    try {
      const descriptors = await this.manager.startServer({
        pluginId, name: server.name, ...startProcess, url: endpoint,
        // A user-selected stdio bridge may need interactive OAuth on first use.
        timeoutMs: startProcess ? 120_000 : 15_000
      });
      signal.throwIfAborted();
      this.check(server);
      this.configs.set(pluginId, server);
      return descriptors;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  /** Task steps can refresh function schemas. Chat SDK loops have a fixed
   * schema, so they receive exactly the same page via discover + call. */
  forNode(trace: ToolTrace, allowed: readonly string[] | undefined, permitted: () => boolean,
    { fixed = false, readOnly = false, inspect = false, direct = [] }: {
      fixed?: boolean; readOnly?: boolean; inspect?: boolean; direct?: readonly string[];
    } = {}) {
    if (this.closed || !permitted() || allowed?.length === 0) return;
    const shared = this.options.shared;
    const canSee = (item: McpToolDescriptor) => (!allowed || allowed.includes(item.qualifiedId)) &&
      (!readOnly || item.annotations?.readOnlyHint === true && item.annotations.destructiveHint !== true);
    const servers = new Map<string, { name: string; config?: BotMcpServerConfig; pluginId: string }>();
    for (const config of this.options.servers()) {
      const pluginId = this.pluginId(config);
      if (!allowed || allowed.some(id => id.startsWith("mcp:" + sourceToken(pluginId) + ":"))) {
        servers.set(config.id, { name: config.name, config, pluginId });
      }
    }
    for (const item of shared?.tools() ?? []) {
      if (canSee(item)) servers.set("plugin_" + sourceToken(item.pluginId), { name: item.serverName, pluginId: item.pluginId });
    }
    if (!servers.size) return;
    const assertAllowed = () => {
      this.options.signal.throwIfAborted();
      if (this.closed || !permitted()) throw new Error("当前任务已停用 Bot MCP");
    };
    // An expert can pin an exact function name. It is still subject to the
    // same live role/workspace checks, approval and private transport as discovery.
    const bind = (descriptors: McpToolDescriptor[], config?: BotMcpServerConfig, assertPage?: () => void) => {
      const registry = new DynamicToolRegistry();
      for (const descriptor of descriptors) {
        const check = () => {
          assertAllowed();
          assertPage?.();
          if (config) {
            this.check(config);
            if (!this.manager.listTools(descriptor.pluginId).includes(descriptor)) throw new Error("MCP 实例已变化");
          }
          else if (!shared!.tools().includes(descriptor)) throw new Error("插件权限或服务已变化");
        };
        const caller = (config ? this.manager : shared!.manager).scopedCaller(async request => {
          check();
          const decision = await this.options.approve(request);
          check();
          return typeof decision === "boolean" ? decision : decision.approved;
        }, this.options.emit, config ? undefined : { lifetime: this.lifetime.signal, check });
        registry.register(mcpDynamicTool(caller, descriptor, (id, name) => {
          check();
          this.options.record(id, name);
        }));
      }
      return registry.toCoreTools(this.options.taskId, this.options.signal, trace);
    };
    const pinned = !fixed && !inspect && direct.length && shared
      ? bind(shared.tools().filter(item => direct.includes(item.qualifiedId) && canSee(item))) : {};
    const pages = new McpToolPages();
    const connect = tool({
      description: "按职责和本轮任务主动选择相关 MCP 服务，按需连接并查找工具。首次连接专属服务需确认。" +
        "query 可按工具名或描述检索，无匹配时省略 query 查看目录，offset 翻页。每个服务只保留当前页，最多保留最近两个服务。服务 [serverId,名称] " +
        JSON.stringify([...servers].map(([id, s]) => [id, s.name])) +
        (fixed ? "。用 bot_mcp_call 执行返回的工具。" : "。下一步直接调用 loaded 中的函数。"),
      parameters: z.object({
        serverId: z.string(), query: z.string().max(128).optional(), offset: z.number().int().min(0).optional()
      }).strict(),
      execute: async ({ serverId, query, offset = 0 }, context) => {
        assertAllowed();
        const server = servers.get(serverId);
        if (!server) return { error: "服务不可用" };
        const { config, pluginId } = server;
        const lookup = pages.begin(serverId);
        const signal = context.abortSignal ? AbortSignal.any([this.options.signal, context.abortSignal]) : this.options.signal;
        const list = config ? await this.connect(config, { ...trace, toolCallId: context.toolCallId }, signal, assertAllowed)
          : shared!.tools().filter(item => item.pluginId === pluginId);
        signal.throwIfAborted();
        assertAllowed();
        if (config) this.check(config);
        const terms = query?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];
        const visible = list.filter(item => canSee(item) && terms.every(term =>
          (item.name + " " + (item.description ?? "")).toLowerCase().includes(term)));
        // The desktop connection test receives names only. Never attach a full
        // catalog to a model turn or execute a sample operation during setup.
        if (inspect) return { loaded: visible.map(item => item.name.slice(0, 160)), total: visible.length };
        const page = visible.slice(offset, offset + MCP_PAGE_SIZE);
        const selected = bind(page, config, lookup.assertCurrent);
        lookup.publish(selected);
        return {
          loaded: Object.keys(selected), total: visible.length,
          nextOffset: offset + page.length < visible.length ? offset + page.length : null,
          ...(fixed && { tools: page.map(item => ({
            name: item.modelFunctionName, description: item.description?.slice(0, 500), inputSchema: item.inputSchema
          })) })
        };
      }
    });
    const call = tool({
      description: "执行 bot_mcp_connect 返回的当前页工具，name 使用 loaded 中的完整函数名，args 按 inputSchema 填写。",
      parameters: z.object({ serverId: z.string(), name: z.string(), args: z.record(z.unknown()) }).strict(),
      execute: async ({ serverId, name, args }, context) => {
        assertAllowed();
        const entry = pages.lookup(serverId, name);
        if (!entry) return { error: "请先连接并加载该工具所在页" };
        const parsed = (entry.parameters as z.ZodTypeAny).safeParse(args);
        if (!parsed.success) return { error: "参数不符合该工具的 inputSchema" };
        return entry.execute!(parsed.data, context);
      }
    });
    return (): Record<string, CoreTool> => {
      if (this.closed || !permitted()) return {};
      if (fixed) return { bot_mcp_connect: chatTool(connect), bot_mcp_call: chatTool(call) };
      return { bot_mcp_connect: connect, ...pinned, ...pages.snapshot() };
    };
  }
}
