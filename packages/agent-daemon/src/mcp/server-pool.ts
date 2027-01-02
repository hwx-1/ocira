import { McpExecutionPool } from "./execution-pool.js";
import type {
  McpAuditSink,
  McpClient,
  McpClientFactory,
  McpExecutionScope,
  McpPromptDefinition,
  McpPromptGetResult,
  McpResourceDefinition,
  McpResourceReadResult,
  McpResourceTemplateDefinition,
  McpServerCapabilities,
  McpServerConfig,
  McpToolDescriptor
} from "./types.js";
import { sourceToken, toModelFunctionName } from "./tool-identity.js";

interface ServerEntry {
  config: McpServerConfig;
  client: McpClient;
  tools: McpToolDescriptor[];
  status: "stopped" | "starting" | "running" | "error";
  lastError?: string;
  refreshing?: Promise<McpToolDescriptor[]>;
}

export class McpServerPool {
  private readonly executions: McpExecutionPool;
  private readonly servers = new Map<string, ServerEntry>();
  private readonly modelNameOwners = new Map<string, string>();
  private readonly byId = new Map<string, McpToolDescriptor>();

  private release(entry: ServerEntry) {
    for (const tool of entry.tools) {
      if (this.byId.get(tool.qualifiedId) !== tool) continue;
      this.byId.delete(tool.qualifiedId);
      this.modelNameOwners.delete(tool.modelFunctionName);
    }
    entry.tools = [];
  }

  constructor(
    private readonly createClient: McpClientFactory,
    private readonly clearGrants: (id: string) => void,
    private readonly onUnexpectedExit: (id: string, error: string) => void,
    private readonly audit?: McpAuditSink,
    private readonly onToolsUpdated?: (id: string, tools: McpToolDescriptor[]) => void
  ) {
    this.executions = new McpExecutionPool(createClient, audit, (id) => {
      void this.refreshTools(id).catch(() => {});
    });
  }

  private publishTools(key: string, entry: ServerEntry, rawTools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: McpToolDescriptor["annotations"] }>): McpToolDescriptor[] {
    const token = sourceToken(key);
    const used = new Set<string>();
    const descriptors: McpToolDescriptor[] = [];
    for (const tool of rawTools) {
      const qualifiedId = `mcp:${token}:${tool.name}`;
      const modelFunctionName = toModelFunctionName(qualifiedId);
      if (used.has(modelFunctionName)) throw new Error(`MCP 工具名冲突: ${tool.name}`);
      used.add(modelFunctionName);
      const owner = this.modelNameOwners.get(modelFunctionName);
      if (owner && owner !== qualifiedId && !entry.tools.some((existing) => existing.qualifiedId === owner)) {
        throw new Error(`模型函数名已被其他来源占用: ${modelFunctionName}`);
      }
      descriptors.push({ ...tool, pluginId: key, serverName: entry.config.name, qualifiedId, modelFunctionName });
    }
    this.release(entry);
    entry.tools = descriptors;
    for (const item of descriptors) {
      this.modelNameOwners.set(item.modelFunctionName, item.qualifiedId);
      this.byId.set(item.qualifiedId, item);
    }
    return [...entry.tools];
  }

  public async startServer(config: McpServerConfig): Promise<McpToolDescriptor[]> {
    const key = config.pluginId;
    const existing = this.servers.get(key);
    if (existing?.status === "starting") throw new Error("MCP 服务正在启动");
    if (existing?.status === "running") {
      if (JSON.stringify(existing.config) === JSON.stringify(config) && existing.config.current?.() !== false) return [...existing.tools];
      this.stopServer(key);
    }
    this.clearGrants(key);
    const client = this.createClient(config, (code, signal, stderr) => {
      const current = this.servers.get(key);
      if (!current || current.client !== client || current.status === "stopped") return;
      this.executions.stop(key);
      this.release(current);
      current.status = "error";
      this.clearGrants(key);
      current.lastError = `MCP Server 退出 (${code ?? signal})${stderr ? `: ${stderr.slice(-400)}` : ""}`;
      this.audit?.({ pluginId: key, action: "process_exited", decision: "recorded", summary: current.lastError.slice(0, 2000) });
      this.onUnexpectedExit(key, current.lastError);
    });
    const entry: ServerEntry = { config, client, tools: [], status: "starting" };
    client.onToolsChanged = () => {
      void this.refreshTools(key).catch(() => {});
    };
    this.servers.set(key, entry);
    try {
      await client.start();
      if (this.servers.get(key) !== entry || entry.status !== "starting") throw new Error("MCP 服务已停止");
      this.audit?.({ pluginId: key, action: "process_started", decision: "allowed", summary: `启动 MCP ${config.name}` });
      const response = await client.listTools();
      if (this.servers.get(key) !== entry || entry.status !== "starting") throw new Error("MCP 服务已停止");
      const descriptors = this.publishTools(key, entry, response.tools ?? []);
      entry.status = "running";
      entry.lastError = undefined;
      return descriptors;
    } catch (error) {
      this.release(entry);
      if (entry.status !== "stopped") {
        entry.status = "error";
        entry.lastError = error instanceof Error ? error.message : String(error);
      }
      client.stop();
      throw error;
    }
  }

  public stopServer(pluginId: string): void {
    const entry = this.servers.get(pluginId);
    if (!entry || entry.status === "stopped") return;
    entry.status = "stopped";
    this.executions.stop(pluginId);
    this.release(entry);
    entry.client.stop();
    this.clearGrants(pluginId);
    this.audit?.({ pluginId, action: "process_exited", decision: "recorded", summary: `停止 MCP ${entry.config.name}` });
  }

  /** Atomically re-fetch and republish tools for a running server (e.g. on `notifications/tools/list_changed`). */
  public async refreshTools(pluginId: string): Promise<McpToolDescriptor[]> {
    const entry = this.servers.get(pluginId);
    if (!entry || entry.status !== "running" || !entry.client.isRunning() || entry.config.current?.() === false) {
      return [];
    }
    if (entry.refreshing) return entry.refreshing;
    const job = (async () => {
      const response = await entry.client.listTools();
      if (this.servers.get(pluginId) !== entry || entry.status !== "running" || entry.config.current?.() === false) {
        return [];
      }
      const updated = this.publishTools(pluginId, entry, response.tools ?? []);
      this.onToolsUpdated?.(pluginId, updated);
      return updated;
    })();
    entry.refreshing = job;
    try {
      return await job;
    } finally {
      if (entry.refreshing === job) entry.refreshing = undefined;
    }
  }

  public capabilities(pluginId: string): McpServerCapabilities {
    const entry = this.servers.get(pluginId);
    if (!entry || entry.status !== "running") return {};
    return entry.client.capabilities?.() ?? {};
  }

  private runningEntry(pluginId: string): ServerEntry {
    const entry = this.servers.get(pluginId);
    if (!entry || entry.status !== "running" || !entry.client.isRunning() || entry.config.current?.() === false) {
      throw new Error("MCP 服务未运行或授权已失效");
    }
    return entry;
  }

  public async listResources(pluginId: string): Promise<{ resources: McpResourceDefinition[]; resourceTemplates: McpResourceTemplateDefinition[] }> {
    const entry = this.runningEntry(pluginId);
    const [res, tpl] = await Promise.all([
      entry.client.listResources ? entry.client.listResources() : Promise.resolve({ resources: [] }),
      entry.client.listResourceTemplates
        ? entry.client.listResourceTemplates().catch(() => ({ resourceTemplates: [] }))
        : Promise.resolve({ resourceTemplates: [] })
    ]);
    return { resources: res.resources ?? [], resourceTemplates: tpl.resourceTemplates ?? [] };
  }

  public async readResource(pluginId: string, uri: string, timeoutMs = 30_000, signal?: AbortSignal): Promise<McpResourceReadResult> {
    const entry = this.runningEntry(pluginId);
    if (!entry.client.readResource) throw new Error("当前 MCP 客户端不支持读取资源");
    const result = await entry.client.readResource(uri, timeoutMs, signal);
    this.runningEntry(pluginId);
    return result;
  }

  public async listPrompts(pluginId: string): Promise<{ prompts: McpPromptDefinition[] }> {
    const entry = this.runningEntry(pluginId);
    if (!entry.client.listPrompts) return { prompts: [] };
    return entry.client.listPrompts();
  }

  public async getPrompt(
    pluginId: string,
    name: string,
    args?: Record<string, string>,
    timeoutMs = 30_000,
    signal?: AbortSignal
  ): Promise<McpPromptGetResult> {
    const entry = this.runningEntry(pluginId);
    if (!entry.client.getPrompt) throw new Error("当前 MCP 客户端不支持读取提示词模板");
    const result = await entry.client.getPrompt(name, args, timeoutMs, signal);
    this.runningEntry(pluginId);
    return result;
  }

  public listTools(pluginId?: string): McpToolDescriptor[] {
    if (pluginId) return [...(this.servers.get(pluginId)?.tools ?? [])];
    return [...this.servers.values()].flatMap((entry) => entry.tools);
  }

  public serverIds(): string[] {
    return [...this.servers.keys()];
  }

  public status(pluginId: string) {
    const entry = this.servers.get(pluginId);
    return entry ? {
      status: entry.status,
      version: entry.config.pluginVersion,
      host: entry.config.url ? new URL(entry.config.url).host : undefined,
      lastError: entry.lastError,
      toolCount: entry.tools.length,
      running: entry.client.isRunning(),
      pid: entry.client.pid()
    } : undefined;
  }

  resolve(qualifiedId: string, scope?: McpExecutionScope) {
    const tool = this.byId.get(qualifiedId);
    if (!tool) throw new Error(`MCP 工具未启用或已消失: ${qualifiedId}`);
    const entry = this.servers.get(tool.pluginId)!;
    const version = entry.config.pluginVersion ?? "";
    const isCurrent = () => this.servers.get(tool.pluginId) === entry && entry.status === "running"
      && (entry.config.pluginVersion ?? "") === version && entry.config.current?.() !== false;
    const client = entry.config.verifyLaunch || scope
      ? this.executions.clientFor(entry.config, tool, isCurrent, scope)
      : entry.client; // already scoped to a private Bot server
    return { tool, client, version, isCurrent };
  }

  public async shutdown(): Promise<void> {
    for (const id of [...this.servers.keys()]) this.stopServer(id);
  }
}
