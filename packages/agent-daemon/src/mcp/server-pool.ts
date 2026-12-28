import { McpExecutionPool } from "./execution-pool.js";
import type { McpExecutionScope, McpAuditSink, McpServerConfig, McpToolDescriptor, McpClientFactory, McpClient } from "./types.js";
import { sourceToken, toModelFunctionName } from "./tool-identity.js";

interface ServerEntry {
  config: McpServerConfig;
  client: McpClient;
  tools: McpToolDescriptor[];
  status: "stopped" | "starting" | "running" | "error";
  lastError?: string;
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
    private readonly audit?: McpAuditSink
  ) {
    this.executions = new McpExecutionPool(createClient, audit);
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
    this.servers.set(key, entry);
    try {
      await client.start();
      if (this.servers.get(key) !== entry || entry.status !== "starting") throw new Error("MCP 服务已停止");
      this.audit?.({ pluginId: key, action: "process_started", decision: "allowed", summary: `启动 MCP ${config.name}` });
      const response = await client.listTools();
      if (this.servers.get(key) !== entry || entry.status !== "starting") throw new Error("MCP 服务已停止");
      const token = sourceToken(key);
      const used = new Set<string>();
      const descriptors: McpToolDescriptor[] = [];
      for (const tool of response.tools ?? []) {
        const qualifiedId = `mcp:${token}:${tool.name}`;
        const modelFunctionName = toModelFunctionName(qualifiedId);
        if (used.has(modelFunctionName)) throw new Error(`MCP 工具名冲突: ${tool.name}`);
        used.add(modelFunctionName);
        const owner = this.modelNameOwners.get(modelFunctionName);
        if (owner && owner !== qualifiedId) throw new Error(`模型函数名已被其他来源占用: ${modelFunctionName}`);
        descriptors.push({ ...tool, pluginId: key, serverName: config.name, qualifiedId, modelFunctionName });
      }
      // Publish both indexes together after validating every descriptor.
      entry.tools = descriptors;
      for (const item of descriptors) {
        this.modelNameOwners.set(item.modelFunctionName, item.qualifiedId);
        this.byId.set(item.qualifiedId, item);
      }
      entry.status = "running";
      entry.lastError = undefined;
      return [...entry.tools];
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
