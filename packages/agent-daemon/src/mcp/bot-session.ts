import { tool, type CoreTool } from "ai";
import { z } from "zod";
import {
  figmaConnectionKind,
  findMainstreamMcpById,
  matchMainstreamMcpServer,
  type BotMcpServerConfig
} from "@myagent/protocol-sdk";
import { DynamicToolRegistry } from "../tools/dynamic-registry.js";
import { McpManager, sourceToken } from "./registry.js";
import type { McpConnectionPool, PooledMcpHandle } from "./connection-pool.js";
import { MCP_PAGE_SIZE, McpToolPages } from "./tool-pages.js";
import { mcpDynamicTool } from "./dynamic-tool.js";
import { MCP_GRANT_PRESETS, MCP_GRANT_PRESET_KEYS, type McpGrantPreset } from "./presets.js";
import { mcpAuthKey, readMcpConfigValues, resolveMcpStdioEnv } from "./oauth-store.js";
import type { McpApprovalHandler, McpServerConfig, McpToolDescriptor, McpToolEventSink, ToolTrace } from "./types.js";

export type McpGrantHandler = (
  target: string,
  signal: AbortSignal
) => Promise<{ granted: boolean; serverId?: string; serverName?: string; message?: string }>;

interface SessionOptions {
  botId: string;
  taskId: string;
  signal: AbortSignal;
  cwd: string;
  servers: () => BotMcpServerConfig[];
  shared?: { manager: McpManager; tools: () => McpToolDescriptor[] };
  /** Optional persistent daemon-wide connection pool to reuse warm MCP connections across turns. */
  pool?: McpConnectionPool;
  approve: McpApprovalHandler;
  openBrowser?: (info: { serverName: string; url: string; endpoint: string }) => void | Promise<void>;
  onOAuthFinished?: (info: { serverName: string; endpoint: string }) => void;
  emit: McpToolEventSink;
  record: (taskId: string, name: string) => void;
}

export type McpToolErrorCode =
  | "POLICY_DENIED"
  | "USER_DENIED"
  | "CONFIG_CHANGED"
  | "QUOTA_EXHAUSTED"
  | "OAUTH_DCR_BLOCKED"
  | "AUTH_REQUIRED"
  | "TIMEOUT"
  | "UNAVAILABLE";

export function classifyMcpError(error: unknown): { code: McpToolErrorCode; message: string; rejected?: true } {
  const raw = error instanceof Error ? error.message : "";
  if (/从不询问/.test(raw)) {
    return {
      code: "POLICY_DENIED",
      rejected: true,
      message: "当前审批策略为「从不询问」，且当前 MCP 工具审批未自动放行此调用，已被策略拒绝（可在设置 → 审批中调整 MCP 工具审批）"
    };
  }
  if (/用户拒绝|未获准连接|本次请求未获准|需要审批处理器/.test(raw)) {
    return { code: "USER_DENIED", rejected: true, message: "本次请求未获准" };
  }
  if (/工具页|已变化|停用|已失效|已变更/.test(raw)) {
    return { code: "CONFIG_CHANGED", message: "服务配置、工具页或权限已变更" };
  }
  if (/429|402|quota|rate[- ]?limit|额度|配额|超限/i.test(raw)) {
    return { code: "QUOTA_EXHAUSTED", message: "服务配额或调用额度已用完（429/Quota）" };
  }
  if (/动态 OAuth 注册|不支持动态 OAuth/.test(raw)) {
    const figmaTip = /figma/i.test(raw)
      ? "（可在 MCP 设置填入访问令牌/已注册 Client ID，或切换本机 Figma 桌面端 MCP）"
      : "（可在 MCP 设置填入访问令牌或已注册的 OAuth Client ID）";
    return {
      code: "OAUTH_DCR_BLOCKED",
      message: `服务尚未完成授权（HTTP 403，远程服务拒绝动态 OAuth 注册）${figmaTip}`
    };
  }
  if (/OAuth|需要授权|\b401\b|\b403\b|unauthorized|forbidden/i.test(raw)) {
    return { code: "AUTH_REQUIRED", message: "服务尚未完成授权（HTTP 401/403）" };
  }
  if (/超时|timed out/i.test(raw)) {
    return { code: "TIMEOUT", message: "服务请求超时" };
  }
  return { code: "UNAVAILABLE", message: "服务不可用，请在 MCP 工具设置中测试连接" };
}

function friendlyMcpError(error: unknown): string {
  return classifyMcpError(error).message;
}

interface SafeMcpToolMeta {
  sessionSignal?: AbortSignal;
  resolveServer?: (args: unknown) => {
    serverId?: string;
    serverName?: string;
    alternatives?: Array<{ serverId: string; serverName: string }>;
  };
}

// Both chat and DAG task loops run on Vercel AI SDK streamText, which aborts the
// entire turn on any thrown tool exception (AI_ToolExecutionError). Preserve real
// cancellation, but convert operational/auth/policy MCP errors into structured
// tool results so the model and Fallback Governor can adapt cleanly without
// leaking local paths, secrets, or subprocess stderr.
function safeMcpTool(entry: CoreTool, meta: SafeMcpToolMeta = {}): CoreTool {
  return {
    ...entry,
    execute: async (args, context) => {
      try {
        return await entry.execute!(args, context);
      } catch (error) {
        context.abortSignal?.throwIfAborted();
        meta.sessionSignal?.throwIfAborted();
        const classified = classifyMcpError(error);
        const serverInfo = meta.resolveServer?.(args);
        return {
          isError: true,
          ...(classified.rejected ? { status: "rejected" as const } : {}),
          code: classified.code,
          ...(serverInfo?.serverId ? { serverId: serverInfo.serverId } : {}),
          ...(serverInfo?.serverName ? { serverName: serverInfo.serverName } : {}),
          ...(serverInfo?.alternatives?.length ? { alternatives: serverInfo.alternatives } : {}),
          error: "MCP " + classified.message + "。停止重试，向用户说明或按自动降级指引处理。"
        };
      }
    }
  };
}

/** Expand declarative preset configFields (e.g. directory picker for filesystem/git) into args/env. */
function resolveConfiguredServerLaunch(server: BotMcpServerConfig): {
  args: string[];
  env: Record<string, string>;
} {
  const baseArgs = [...(server.args ?? [])];
  const env = server.transport === "stdio" ? resolveMcpStdioEnv(server.id) : {};
  const preset = matchMainstreamMcpServer({ name: server.name, url: server.url, args: baseArgs });
  if (!preset?.configFields?.length) return { args: baseArgs, env };

  const key = server.transport === "http" && server.url
    ? mcpAuthKey({ url: server.url })
    : mcpAuthKey({ serverId: server.id });
  const configValues = readMcpConfigValues(key);

  for (const field of preset.configFields) {
    const rawVal = configValues[field.key] ?? (field.defaultValue !== undefined ? String(field.defaultValue) : "");
    const val = String(rawVal).trim();
    if (!val) continue;
    if (field.envKey && /^[A-Za-z_][A-Za-z0-9_]*$/.test(field.envKey) && !env[field.envKey]) {
      env[field.envKey] = val;
    }
    if (server.transport === "stdio") {
      if (field.argFlag) {
        const flagIdx = baseArgs.indexOf(field.argFlag);
        if (flagIdx !== -1 && flagIdx + 1 < baseArgs.length) {
          baseArgs[flagIdx + 1] = val;
        } else {
          baseArgs.push(field.argFlag, val);
        }
      } else if (field.argPosition === "append") {
        // Replace trailing placeholder directory (like `/path/to/allowed/dir`) or append.
        const placeholderIdx = baseArgs.findIndex((a) => /^\/path\/to\/|^<.+>$/.test(a));
        if (placeholderIdx !== -1) baseArgs[placeholderIdx] = val;
        else if (!baseArgs.includes(val)) baseArgs.push(val);
      }
    }
  }
  return { args: baseArgs, env };
}

/** Owned by one live desktop attempt. A model selects a configured server by
 * ID, never a command, path or URL. A connection never enters the global catalog. */
export class BotMcpSession {
  private readonly manager = new McpManager();
  private readonly lifetime = new AbortController();
  private readonly starting = new Map<string, Promise<McpToolDescriptor[]>>();
  private readonly configs = new Map<string, BotMcpServerConfig>();
  private readonly pooledHandles = new Map<string, PooledMcpHandle>();
  private closed = false;

  constructor(private readonly options: SessionOptions) {
    options.signal.addEventListener("abort", this.close, { once: true });
  }

  readonly close = () => {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
    this.options.signal.removeEventListener("abort", this.close);
    for (const handle of this.pooledHandles.values()) handle.release();
    this.pooledHandles.clear();
    for (const id of this.manager.serverIds()) this.manager.stopServer(id);
    this.configs.clear();
  };

  private pluginId(server: BotMcpServerConfig) {
    return "bot/" + this.options.botId + "/" + server.id;
  }

  private managerFor(pluginId: string): McpManager {
    return this.pooledHandles.get(pluginId)?.manager ?? this.manager;
  }

  private check(server: BotMcpServerConfig) {
    this.options.signal.throwIfAborted();
    const current = this.options.servers().find(item => item.id === server.id);
    if (this.closed || !current || JSON.stringify(server) !== JSON.stringify(current)) {
      const pluginId = this.pluginId(server);
      const pooled = this.pooledHandles.get(pluginId);
      if (pooled) {
        pooled.release();
        this.pooledHandles.delete(pluginId);
        this.options.pool?.invalidateServer(server.id);
      }
      this.manager.stopServer(pluginId);
      throw new Error("Bot MCP 配置或任务权限已变化，请重新选择服务");
    }
  }

  private async connect(server: BotMcpServerConfig, trace: ToolTrace, signal: AbortSignal, check: () => void, preapproved = false) {
    this.check(server);
    const pluginId = this.pluginId(server);
    const existing = this.configs.get(pluginId);
    const activeMgr = this.managerFor(pluginId);
    if (existing && activeMgr.status(pluginId)?.running) {
      this.check(existing);
      return activeMgr.listTools(pluginId);
    }
    const pending = this.starting.get(pluginId);
    if (pending) return pending;
    const start = this.start(server, pluginId, trace, signal, check, preapproved);
    this.starting.set(pluginId, start);
    try {
      return await start;
    } finally {
      this.starting.delete(pluginId);
    }
  }

  private async start(server: BotMcpServerConfig, pluginId: string, trace: ToolTrace, signal: AbortSignal, check: () => void, preapproved = false) {
    signal.throwIfAborted();
    const { args: resolvedArgs, env: resolvedEnv } = resolveConfiguredServerLaunch(server);
    const startProcess = server.transport === "stdio"
      ? { command: server.command!, args: resolvedArgs, cwd: this.options.cwd } : undefined;
    const endpoint = server.transport === "http" ? server.url! : undefined;
    const desktop = figmaConnectionKind(server) === "figma-desktop";
    if (!preapproved) {
      const decision = await this.options.approve({
        ...trace, taskId: this.options.taskId, pluginId, serverName: server.name, toolName: "initialize",
        phase: "connect", startProcess, endpoint, args: {}, riskLevel: "high", readOnly: false, abortSignal: signal
      });
      signal.throwIfAborted();
      const approved = typeof decision === "boolean" ? decision : decision.approved;
      const reason = typeof decision === "boolean" ? undefined : decision.reason;
      if (!approved) throw new Error(reason || "未获准连接 Bot MCP 服务");
    }
    this.check(server);
    check();
    let oauthOpened = false;
    const serverConfig: McpServerConfig = {
      pluginId,
      serverId: server.id,
      name: server.name,
      ...startProcess,
      ...(Object.keys(resolvedEnv).length ? { env: resolvedEnv } : {}),
      ...(startProcess ? { hostProcess: true } : {}),
      url: endpoint,
      ...(endpoint && server.bearerTokenEnvVar ? { bearerTokenEnvVar: server.bearerTokenEnvVar } : {}),
      ...(endpoint && server.activeAccountId ? { accountId: server.activeAccountId } : {}),
      // The desktop connector must never receive a credential saved for the hosted server.
      useAuthStore: Boolean(endpoint) && !desktop,
      openBrowser:
        endpoint && !desktop && this.options.openBrowser
          ? async (authUrl) => {
              oauthOpened = true;
              await this.options.openBrowser!({ serverName: server.name, url: authUrl, endpoint });
            }
          : undefined,
      // Interactive OAuth browser login or first npx/uvx fetch needs a generous budget.
      timeoutMs: desktop ? 8000 : startProcess ? 120_000 : this.options.openBrowser ? 200_000 : 20_000
    };

    if (this.options.pool) {
      try {
        const handle = await this.options.pool.acquire(server.id, serverConfig);
        if (signal.aborted || this.closed) {
          handle.release();
          signal.throwIfAborted();
          throw new Error("当前任务已停用 Bot MCP");
        }
        this.check(server);
        const prev = this.pooledHandles.get(pluginId);
        if (prev && prev !== handle) prev.release();
        this.pooledHandles.set(pluginId, handle);
        this.configs.set(pluginId, server);
        return handle.tools;
      } finally {
        if (oauthOpened && endpoint) {
          this.options.onOAuthFinished?.({ serverName: server.name, endpoint });
        }
      }
    }

    const stop = () => this.manager.stopServer(pluginId);
    signal.addEventListener("abort", stop, { once: true });
    try {
      const descriptors = await this.manager.startServer(serverConfig);
      signal.throwIfAborted();
      this.check(server);
      this.configs.set(pluginId, server);
      return descriptors;
    } finally {
      signal.removeEventListener("abort", stop);
      if (oauthOpened && endpoint) {
        this.options.onOAuthFinished?.({ serverName: server.name, endpoint });
      }
    }
  }

  /** Task steps can refresh function schemas. Chat SDK loops have a fixed
   * schema, so they receive exactly the same page via discover + call. */
  forNode(trace: ToolTrace, allowed: readonly string[] | undefined, permitted: () => boolean,
    { fixed = false, readOnly = false, inspect = false, preapproved = false, direct = [], grant, grantTargets }: {
      fixed?: boolean; readOnly?: boolean; inspect?: boolean; preapproved?: boolean; direct?: readonly string[];
      grant?: McpGrantHandler; grantTargets?: readonly string[];
    } = {}) {
    if (this.closed || !permitted() || allowed?.length === 0) return;
    const shared = this.options.shared;
    const canSee = (item: McpToolDescriptor) => (!allowed || allowed.includes(item.qualifiedId)) &&
      (!readOnly || item.annotations?.readOnlyHint === true && item.annotations.destructiveHint !== true);
    const discoverServers = () => {
      const found = new Map<string, { name: string; config?: BotMcpServerConfig; pluginId: string }>();
      for (const config of this.options.servers()) {
        const pluginId = this.pluginId(config);
        if (!allowed || allowed.some(id => id.startsWith("mcp:" + sourceToken(pluginId) + ":"))) {
          found.set(config.id, { name: config.name, config, pluginId });
        }
      }
      for (const item of shared?.tools() ?? []) {
        if (canSee(item)) found.set("plugin_" + sourceToken(item.pluginId), { name: item.serverName, pluginId: item.pluginId });
      }
      return found;
    };
    const initialServers = discoverServers();
    if (!initialServers.size && !grant) return;
    const assertAllowed = () => {
      this.options.signal.throwIfAborted();
      if (this.closed || !permitted()) throw new Error("当前任务已停用 Bot MCP");
    };
    // An expert can pin an exact function name. It is still subject to the
    // same live role/workspace checks, approval and private transport as discovery.
    const bind = (descriptors: McpToolDescriptor[], config?: BotMcpServerConfig, assertPage?: () => void) => {
      const registry = new DynamicToolRegistry();
      for (const descriptor of descriptors) {
        const mgr = config ? this.managerFor(descriptor.pluginId) : shared!.manager;
        const isPooled = Boolean(config && this.pooledHandles.has(descriptor.pluginId));
        const check = () => {
          assertAllowed();
          assertPage?.();
          if (config) {
            this.check(config);
            if (!mgr.listTools(descriptor.pluginId).includes(descriptor)) throw new Error("MCP 实例已变化");
          }
          else if (!shared!.tools().includes(descriptor)) throw new Error("插件权限或服务已变化");
        };
        const caller = mgr.scopedCaller(async request => {
          check();
          const decision = await this.options.approve(request);
          check();
          return decision;
        }, this.options.emit, !config || isPooled ? { lifetime: this.lifetime.signal, check } : undefined);
        registry.register(mcpDynamicTool(caller, descriptor, (id, name) => {
          check();
          this.options.record(id, name);
        }));
      }
      const coreTools = registry.toCoreTools(this.options.taskId, this.options.signal, trace);
      if (inspect || fixed) return coreTools;
      const descriptorByModelName = new Map(descriptors.map((item) => [item.modelFunctionName, item]));
      return Object.fromEntries(
        Object.entries(coreTools).map(([name, entry]) => {
          const desc = descriptorByModelName.get(name);
          const sid = config?.id ?? (desc ? "plugin_" + sourceToken(desc.pluginId) : undefined);
          return [
            name,
            safeMcpTool(entry, {
              sessionSignal: this.options.signal,
              resolveServer: () => ({
                ...(sid ? { serverId: sid } : {}),
                ...(desc?.serverName ? { serverName: desc.serverName } : {})
              })
            })
          ];
        })
      );
    };
    const pinned = !fixed && !inspect && direct.length && shared
      ? bind(shared.tools().filter(item => direct.includes(item.qualifiedId) && canSee(item))) : {};
    const pages = new McpToolPages();
    const loadPage = async (
      serverId: string,
      { query, offset = 0, preapproved = false }: { query?: string; offset?: number; preapproved?: boolean },
      context: { toolCallId: string; abortSignal?: AbortSignal }
    ) => {
      assertAllowed();
      const server = discoverServers().get(serverId);
      if (!server) return { error: "服务不可用" } as const;
      const { config, pluginId } = server;
      const lookup = pages.begin(serverId);
      const signal = context.abortSignal ? AbortSignal.any([this.options.signal, context.abortSignal]) : this.options.signal;
      const list = config ? await this.connect(config, { ...trace, toolCallId: context.toolCallId }, signal, assertAllowed, preapproved)
        : shared!.tools().filter(item => item.pluginId === pluginId);
      signal.throwIfAborted();
      assertAllowed();
      if (config) this.check(config);
      const terms = query?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];
      const desktop = figmaConnectionKind(config) === "figma-desktop";
      const visible = list.filter(item => canSee(item) &&
        (!desktop || (item.annotations?.destructiveHint !== true && item.annotations?.readOnlyHint !== false &&
          /^(get_design_context|get_metadata|get_screenshot|get_variable_defs|get_code_connect_map|get_figjam|whoami)$/.test(item.name))) &&
        terms.every(term =>
        (item.name + " " + (item.description ?? "")).toLowerCase().includes(term)));
      // The desktop connection test receives names only. Never attach a full
      // catalog to a model turn or execute a sample operation during setup.
      if (inspect) return { loaded: visible.map(item => item.name.slice(0, 160)), total: visible.length };
      const page = visible.slice(offset, offset + MCP_PAGE_SIZE);
      const selected = bind(page, config, lookup.assertCurrent);
      lookup.publish(selected);
      const activeMgr = config ? this.managerFor(pluginId) : shared!.manager;
      const serverCaps = activeMgr.capabilities(pluginId);
      return {
        serverId,
        serverName: server.name,
        loaded: Object.keys(selected), total: visible.length,
        nextOffset: offset + page.length < visible.length ? offset + page.length : null,
        ...(serverCaps.resources || serverCaps.prompts
          ? { capabilities: { resources: Boolean(serverCaps.resources), prompts: Boolean(serverCaps.prompts) } }
          : {}),
        ...(fixed && { tools: page.map(item => ({
          name: item.modelFunctionName, description: item.description?.slice(0, 500), inputSchema: item.inputSchema
        })) })
      };
    };
    const connect = tool({
      description: "按职责和本轮任务主动选择相关 MCP 服务，按需连接并查找工具。已启用服务可直接连接握手，工具执行按当前 MCP 审批策略处理。" +
        "query 可按工具名或描述检索，无匹配时省略 query 查看目录，offset 翻页。每个服务只保留当前页，最多保留最近两个服务。服务 [serverId,名称] " +
        JSON.stringify([...initialServers].map(([id, s]) => [id, s.name])) +
        (grant ? "（若通过 request_mcp_access 新配置了服务，使用其返回的 serverId）。" : "") +
        (fixed ? "用 bot_mcp_call 执行返回的工具。" : "下一步直接调用 loaded 中的函数。"),
      parameters: z.object({
        serverId: z.string(), query: z.string().max(128).optional(), offset: z.number().int().min(0).optional()
      }).strict(),
      execute: async ({ serverId, query, offset = 0 }, context) => loadPage(serverId, { query, offset, preapproved }, context)
    });
    const warmToolHints = [...initialServers]
      .flatMap(([id, srv]) => {
        const list = srv.config
          ? this.options.pool?.peekTools(srv.config.id)
          : shared?.tools().filter((item) => item.pluginId === srv.pluginId);
        if (!list?.length) return [];
        const desktop = figmaConnectionKind(srv.config) === "figma-desktop";
        const names = list
          .filter((item) =>
            canSee(item) &&
            (!desktop || (item.annotations?.destructiveHint !== true && item.annotations?.readOnlyHint !== false &&
              /^(get_design_context|get_metadata|get_screenshot|get_variable_defs|get_code_connect_map|get_figjam|whoami)$/.test(item.name)))
          )
          .slice(0, 8)
          .map((item) => item.name);
        return names.length ? [[id, names] as const] : [];
      });
    const call = tool({
      description:
        "执行 MCP 工具。支持两种用法：(1) 调用 bot_mcp_connect 返回的当前页工具名；(2) 对已知工具名可直接传 serverId + 工具名，自动按需连接并单步执行（无需先调 bot_mcp_connect）。" +
        (warmToolHints.length ? " 已知就绪工具 [serverId,[toolNames]] " + JSON.stringify(warmToolHints) + "。" : ""),
      parameters: z.object({ serverId: z.string(), name: z.string(), args: z.record(z.unknown()) }).strict(),
      execute: async ({ serverId, name, args }, context) => {
        assertAllowed();
        let entry = pages.lookup(serverId, name);
        if (!entry) {
          // Single-step auto-lazy-connect: look up exact tool name or modelFunctionName on serverId.
          const server = discoverServers().get(serverId);
          if (!server) return { error: "请先连接并加载该工具所在页" };
          const { config, pluginId } = server;
          const signal = context.abortSignal ? AbortSignal.any([this.options.signal, context.abortSignal]) : this.options.signal;
          const list = config
            ? await this.connect(config, { ...trace, toolCallId: context.toolCallId }, signal, assertAllowed, preapproved)
            : shared!.tools().filter((item) => item.pluginId === pluginId);
          signal.throwIfAborted();
          assertAllowed();
          if (config) this.check(config);
          const desktop = figmaConnectionKind(config) === "figma-desktop";
          const matched = list.find((item) =>
            (item.modelFunctionName === name || item.name === name) &&
            canSee(item) &&
            (!desktop || (item.annotations?.destructiveHint !== true && item.annotations?.readOnlyHint !== false &&
              /^(get_design_context|get_metadata|get_screenshot|get_variable_defs|get_code_connect_map|get_figjam|whoami)$/.test(item.name)))
          );
          if (!matched) return { error: "请先连接并加载该工具所在页" };
          const bound = bind([matched], config);
          entry = bound[matched.modelFunctionName];
          if (!entry) return { error: "请先连接并加载该工具所在页" };
        }
        const parsed = (entry.parameters as z.ZodTypeAny).safeParse(args);
        if (!parsed.success) return { error: "参数不符合该工具的 inputSchema" };
        return entry.execute!(parsed.data, context);
      }
    });
    const hasConnectedCapability = (cap: "resources" | "prompts") => {
      for (const server of discoverServers().values()) {
        const mgr = server.config ? this.managerFor(server.pluginId) : shared?.manager;
        if (!mgr?.status(server.pluginId)?.running) continue;
        if (mgr.capabilities(server.pluginId)[cap]) return true;
      }
      return false;
    };

    const ensureConnectedServer = async (
      serverId: string,
      context: { toolCallId: string; abortSignal?: AbortSignal }
    ) => {
      assertAllowed();
      const server = discoverServers().get(serverId);
      if (!server) return { error: "服务不可用" } as const;
      const { config, pluginId } = server;
      const signal = context.abortSignal ? AbortSignal.any([this.options.signal, context.abortSignal]) : this.options.signal;
      if (config) {
        await this.connect(config, { ...trace, toolCallId: context.toolCallId }, signal, assertAllowed, preapproved);
        signal.throwIfAborted();
        assertAllowed();
        this.check(config);
      }
      const mgr = config ? this.managerFor(pluginId) : shared!.manager;
      return { server, mgr, signal } as const;
    };

    const resourceTool = tool({
      description:
        "列出或读取 MCP 服务暴露的只读资源（MCP Resources，如文档、数据库表结构、Figma 变量或工单详情）。" +
        "action=\"list\" 列出可用资源与 URI 模板；action=\"read\" 按 uri 读取具体内容。",
      parameters: z.object({
        serverId: z.string(),
        action: z.enum(["list", "read"]),
        uri: z.string().max(4096).optional()
      }).strict(),
      execute: async ({ serverId, action, uri }, context) => {
        const conn = await ensureConnectedServer(serverId, context);
        if ("error" in conn) return conn;
        const { server, mgr, signal } = conn;
        if (action === "list") {
          const listed = await mgr.listResources(server.pluginId);
          return {
            serverId,
            serverName: server.name,
            resources: listed.resources,
            resourceTemplates: listed.resourceTemplates
          };
        }
        if (!uri?.trim()) return { error: "读取 MCP 资源需要提供 uri" };
        const decision = await this.options.approve({
          ...trace,
          toolCallId: context.toolCallId,
          taskId: this.options.taskId,
          pluginId: server.pluginId,
          serverName: server.name,
          toolName: "resources/read",
          phase: "call",
          args: { uri: uri.trim() },
          riskLevel: "medium",
          readOnly: true,
          abortSignal: signal
        });
        signal.throwIfAborted();
        assertAllowed();
        if (server.config) this.check(server.config);
        const approved = typeof decision === "boolean" ? decision : decision.approved;
        const reason = typeof decision === "boolean" ? undefined : decision.reason;
        if (!approved) throw new Error(reason || "用户拒绝读取 MCP 资源");
        const startedAt = Date.now();
        this.options.emit({
          ...trace,
          toolCallId: context.toolCallId,
          taskId: this.options.taskId,
          pluginId: server.pluginId,
          serverName: server.name,
          toolName: "resources/read",
          phase: "started",
          args: { uri: uri.trim() }
        });
        try {
          const res = await mgr.readResource(server.pluginId, uri.trim(), 30_000, signal);
          this.options.record(this.options.taskId, `mcp:${server.name}:resources/read`);
          this.options.emit({
            ...trace,
            toolCallId: context.toolCallId,
            taskId: this.options.taskId,
            pluginId: server.pluginId,
            serverName: server.name,
            toolName: "resources/read",
            phase: "completed",
            durationMs: Date.now() - startedAt
          });
          return { serverId, serverName: server.name, ...res };
        } catch (err) {
          this.options.emit({
            ...trace,
            toolCallId: context.toolCallId,
            taskId: this.options.taskId,
            pluginId: server.pluginId,
            serverName: server.name,
            toolName: "resources/read",
            phase: "failed",
            error: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - startedAt
          });
          throw err;
        }
      }
    });

    const promptTool = tool({
      description:
        "列出或展开 MCP 服务提供的标准 Prompt 模板（MCP Prompts）。" +
        "action=\"list\" 列出模板名称与参数；action=\"get\" 按 name 与可选 args 获取展开后的消息模板。",
      parameters: z.object({
        serverId: z.string(),
        action: z.enum(["list", "get"]),
        name: z.string().max(256).optional(),
        args: z.record(z.string()).optional()
      }).strict(),
      execute: async ({ serverId, action, name, args }, context) => {
        const conn = await ensureConnectedServer(serverId, context);
        if ("error" in conn) return conn;
        const { server, mgr, signal } = conn;
        if (action === "list") {
          const listed = await mgr.listPrompts(server.pluginId);
          return { serverId, serverName: server.name, prompts: listed.prompts };
        }
        if (!name?.trim()) return { error: "获取 MCP Prompt 模板需要提供 name" };
        const decision = await this.options.approve({
          ...trace,
          toolCallId: context.toolCallId,
          taskId: this.options.taskId,
          pluginId: server.pluginId,
          serverName: server.name,
          toolName: "prompts/get",
          phase: "call",
          args: { name: name.trim(), ...(args ? { args } : {}) },
          riskLevel: "medium",
          readOnly: true,
          abortSignal: signal
        });
        signal.throwIfAborted();
        assertAllowed();
        if (server.config) this.check(server.config);
        const approved = typeof decision === "boolean" ? decision : decision.approved;
        const reason = typeof decision === "boolean" ? undefined : decision.reason;
        if (!approved) throw new Error(reason || "用户拒绝获取 MCP Prompt 模板");
        const startedAt = Date.now();
        this.options.emit({
          ...trace,
          toolCallId: context.toolCallId,
          taskId: this.options.taskId,
          pluginId: server.pluginId,
          serverName: server.name,
          toolName: "prompts/get",
          phase: "started",
          args: { name: name.trim() }
        });
        try {
          const res = await mgr.getPrompt(server.pluginId, name.trim(), args, 30_000, signal);
          this.options.record(this.options.taskId, `mcp:${server.name}:prompts/get`);
          this.options.emit({
            ...trace,
            toolCallId: context.toolCallId,
            taskId: this.options.taskId,
            pluginId: server.pluginId,
            serverName: server.name,
            toolName: "prompts/get",
            phase: "completed",
            durationMs: Date.now() - startedAt
          });
          return { serverId, serverName: server.name, ...res };
        } catch (err) {
          this.options.emit({
            ...trace,
            toolCallId: context.toolCallId,
            taskId: this.options.taskId,
            pluginId: server.pluginId,
            serverName: server.name,
            toolName: "prompts/get",
            phase: "failed",
            error: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - startedAt
          });
          throw err;
        }
      }
    });

    const activeGrantTargets = (grantTargets?.length ? grantTargets : MCP_GRANT_PRESET_KEYS) as [string, ...string[]];
    const targetSummary = activeGrantTargets
      .map(id => `${id}（${MCP_GRANT_PRESETS[id as McpGrantPreset]?.name ?? findMainstreamMcpById(id)?.name ?? id}）`)
      .join("、");
    const requestAccess = grant ? tool({
      description: "当本轮任务需要主流外部 MCP 服务但尚未配置时，立即调用此工具为用户弹出内联连接器卡片并自动连接。" +
        `target 只能从以下预设中选择：${targetSummary}。` +
        "用户在卡片内确认（或完成凭证/目录/登录）后会自动保存配置、连接服务并立即返回可用工具继续当前对话。",
      parameters: z.object({ target: z.enum(activeGrantTargets) }).strict(),
      execute: async ({ target }, context) => {
        assertAllowed();
        const signal = context.abortSignal ? AbortSignal.any([this.options.signal, context.abortSignal]) : this.options.signal;
        const result = await grant(target, signal);
        signal.throwIfAborted();
        if (!result.granted || !result.serverId) {
          return { granted: false, message: result.message ?? "用户未授权配置该服务。" };
        }
        try {
          const page = await loadPage(result.serverId, { offset: 0, preapproved: true }, context);
          if ("error" in page) {
            return {
              granted: true, connected: false, serverId: result.serverId, serverName: result.serverName,
              error: "服务已保存，但当前无法连接：" + page.error
            };
          }
          return {
            granted: true,
            connected: true,
            ...page,
            message: fixed
              ? "已完成配置并连接。请直接用 bot_mcp_call 调用已加载工具，或用 bot_mcp_connect({ serverId }) 检索更多工具。"
              : "已完成配置并连接，已加载的工具已直接挂载到下一步，可直接调用；如需更多工具可用 bot_mcp_connect({ serverId }) 检索。"
          };
        } catch (error) {
          signal.throwIfAborted();
          return {
            granted: true,
            connected: false,
            serverId: result.serverId,
            serverName: result.serverName,
            error: "已保存配置，但连接失败：MCP " + friendlyMcpError(error) + "。可引导用户完成浏览器登录或检查服务状态后重试。"
          };
        }
      }
    }) : undefined;
    const resolveServerMeta = (args: unknown) => {
      const sid = args && typeof args === "object" && typeof (args as { serverId?: unknown }).serverId === "string"
        ? (args as { serverId: string }).serverId
        : undefined;
      if (!sid) return {};
      const map = discoverServers();
      const current = map.get(sid);
      if (!current) return { serverId: sid };
      const brand = current.config
        ? matchMainstreamMcpServer({ name: current.config.name, url: current.config.url, args: current.config.args })?.brand
        : undefined;
      const alternatives = brand
        ? [...map.entries()]
            .filter(([otherId, other]) => {
              if (otherId === sid || !other.config) return false;
              const otherBrand = matchMainstreamMcpServer({ name: other.config.name, url: other.config.url, args: other.config.args })?.brand;
              return otherBrand === brand;
            })
            .map(([otherId, other]) => ({ serverId: otherId, serverName: other.name }))
        : undefined;
      return {
        serverId: sid,
        serverName: current.name,
        ...(alternatives?.length ? { alternatives } : {})
      };
    };
    const wrap = (entry: CoreTool, withServerMeta = false) =>
      inspect
        ? entry
        : safeMcpTool(entry, {
            sessionSignal: this.options.signal,
            ...(withServerMeta ? { resolveServer: resolveServerMeta } : {})
          });
    const safeConnect = wrap(connect, true);
    const safeCall = wrap(call, true);
    const safeResource = wrap(resourceTool, true);
    const safePrompt = wrap(promptTool, true);
    const safeRequestAccess = requestAccess ? wrap(requestAccess) : undefined;
    return (): Record<string, CoreTool> => {
      if (this.closed || !permitted()) return {};
      if (fixed) {
        return {
          ...(safeRequestAccess ? { request_mcp_access: safeRequestAccess } : {}),
          bot_mcp_connect: safeConnect,
          bot_mcp_call: safeCall,
          bot_mcp_resource: safeResource,
          bot_mcp_prompt: safePrompt
        };
      }
      const hasServers = discoverServers().size > 0;
      return {
        ...(safeRequestAccess ? { request_mcp_access: safeRequestAccess } : {}),
        ...(hasServers ? { bot_mcp_connect: safeConnect } : {}),
        ...(hasServers && hasConnectedCapability("resources") ? { bot_mcp_resource: safeResource } : {}),
        ...(hasServers && hasConnectedCapability("prompts") ? { bot_mcp_prompt: safePrompt } : {}),
        ...pinned,
        ...pages.snapshot()
      };
    };
  }
}
