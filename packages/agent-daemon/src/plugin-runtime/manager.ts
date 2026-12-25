import { registerMcpTools } from "./mcp-registration.js";
import { SkillAccess } from "./skill-access.js";
import { decorateRecord } from "./status.js";
import type { McpApprovalHandler, McpToolEventSink, ToolTrace } from "../mcp/types.js";
import path from "node:path";
import type { CoreTool } from "ai";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { daemonDb } from "../db/sqlite.js";
import { McpManager } from "../mcp/registry.js";
import { providerRegistry } from "../model-provider-runtime/global.js";
import { dshRuntime } from "../dsh/runtime.js";
import { PluginProcessRegistry } from "./process-registry.js";
import { jsonSchemaToZod, DynamicToolRegistry } from "./tool-registry.js";

/**
 * Daemon 进程内的插件能力协调器。
 * 第三方代码仍由 McpManager/PluginProcessHost 独立进程运行；本类只处理已登记记录、
 * Skill 文本和工具描述，不持有插件 Node 上下文。
 */
export class PluginRuntimeManager {
  readonly dynamicTools = new DynamicToolRegistry();
  readonly processes = new PluginProcessRegistry();
  /** 由传输层注入人工审批，未注入时拒绝调用。 */
  public mcpApprovalHandler?: McpApprovalHandler;
  public mcpToolEventHandler?: McpToolEventSink;

  readonly mcp = new McpManager(
    async (request) => {
      if (this.mcpApprovalHandler) return this.mcpApprovalHandler(request);
      // 没有真实审批桥时一律拒绝，包括只读工具；避免测试策略意外变成生产自动放行。
      return false;
    },
    (entry) => {
      daemonDb.pluginRegistry.audit({
        pluginId: entry.pluginId,
        action: entry.action,
        decision: entry.decision,
        summary: entry.summary
      });
    },
    (pluginId, error) => {
      this.dynamicTools.unregisterByPlugin(pluginId);
      this.syncErrors.set(pluginId, error);
    },
    (event) => this.mcpToolEventHandler?.(event)
  );

  private readonly skills = new SkillAccess(() => daemonDb.pluginRegistry, (id, name) => this.recordDynamicToolCall(id, name));
  private readonly syncErrors = new Map<string, string>();

  /** 根据数据库中的启用记录对账：启动新 MCP、移除停用来源、同步插件进程。 */
  public async sync(records = daemonDb.pluginRegistry.list()): Promise<{ started: string[]; errors: Array<{ pluginId: string; error: string }> }> {
    const started: string[] = [];
    const errors: Array<{ pluginId: string; error: string }> = [];
    const enabledMcp = new Set<string>();
    const enabledChildPlugins = new Set<string>();
    const currentIds = new Set(records.map((record) => record.id));
    this.processes.records = daemonDb.pluginRegistry;

    // 已删除登记或遗留的旧进程也必须回收，不能只遍历当前仍存在的记录。
    for (const running of this.processes.list()) {
      if (!currentIds.has(running.pluginId)) await this.processes.stop(running.pluginId);
    }
    for (const tool of this.dynamicTools.list()) {
      if (!currentIds.has(tool.pluginId)) this.dynamicTools.unregisterByPlugin(tool.pluginId);
    }
    for (const pluginId of this.mcp.serverIds()) {
      if (!currentIds.has(pluginId)) this.mcp.stopServer(pluginId);
    }
    for (const provider of providerRegistry.list()) {
      if (!currentIds.has(provider.providerId)) await providerRegistry.unregister(provider.providerId);
    }
    for (const pluginId of dshRuntime.runningIds()) {
      if (!currentIds.has(pluginId)) await dshRuntime.stop(pluginId);
    }

    for (const record of records) {
      if (!record.enabled) {
        this.syncErrors.delete(record.id);
        this.dynamicTools.unregisterByPlugin(record.id);
        this.mcp.stopServer(record.id);
        await this.processes.stop(record.id);
        if (record.manifest.kinds.includes("dsh-plugin")) await dshRuntime.stop(record.id);
        if (record.manifest.kinds.includes("model-provider") && providerRegistry.list().some((p) => p.providerId === record.id)) {
          await providerRegistry.setEnabled(record.id, false);
        }
        continue;
      }
      if (record.manifest.kinds.includes("model-provider")) {
        try {
          const directory = record.source.root ?? path.dirname(record.source.manifestPath ?? "");
          const entry = record.manifest.entry;
          if (!entry) throw new Error("Provider 缺少入口");
          const entryPath = path.isAbsolute(entry) ? entry : path.resolve(directory, entry);
          if (!providerRegistry.list().some((p) => p.providerId === record.id)) {
            await providerRegistry.register({
              providerId: record.id,
              entry: entryPath,
              cwd: directory,
              env: {},
              enableNodePermissions: true,
              readRoots: [directory],
              // 清单/登记元数据可被扫描与导出，绝不能承载 API Key。
              // Provider 凭据的独立加密配置通道尚未实现，因此这里只传非敏感运行配置。
              ...(record.manifest.metadata.providerOptions !== undefined
                ? { providerConfig: record.manifest.metadata.providerOptions }
                : {})
            });
          } else {
            await providerRegistry.setEnabled(record.id, true);
          }
          started.push(record.id);
          this.syncErrors.delete(record.id);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.syncErrors.set(record.id, message);
          errors.push({ pluginId: record.id, error: message });
        }
      }
      if (record.manifest.kinds.includes("dsh-plugin")) {
        try {
          const directory = record.source.root ?? path.dirname(record.source.manifestPath ?? "");
          const entryPath = record.manifest.entry
            ? (path.isAbsolute(record.manifest.entry) ? record.manifest.entry : path.resolve(directory, record.manifest.entry))
            : "";
          const dsh = await dshRuntime.start(record.id, {
            entry: entryPath,
            inject: record.manifest.inject,
            ...(record.manifest.metadata.dsh as { inject?: string[] } | undefined)?.inject
              ? { inject: (record.manifest.metadata.dsh as { inject?: string[] }).inject }
              : {}
          });
          this.dynamicTools.unregisterByPlugin(record.id);
          for (const tool of dsh.tools) {
            const name = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_");
            this.dynamicTools.register({
              id: `plugin:${record.id}:${name}`,
              name,
              description: tool.description ?? `DSH tool ${tool.name}`,
              inputSchema: jsonSchemaToZod(tool.inputSchema as Record<string, unknown> | undefined),
              source: "plugin",
              pluginId: record.id,
              execute: async (args, context) => {
                this.recordDynamicToolCall(context.taskId, name);
                return dshRuntime.callTool(record.id, tool.name, args, context.taskId);
              }
            });
          }
          this.syncErrors.delete(record.id);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.syncErrors.set(record.id, message);
          errors.push({ pluginId: record.id, error: message });
          this.dynamicTools.unregisterByPlugin(record.id);
        }
      }
      if (record.runtime === "node-child"
        && !record.manifest.kinds.includes("model-provider")
        && !record.manifest.kinds.includes("dsh-plugin")) {
        enabledChildPlugins.add(record.id);
        const existing = this.processes.get(record.id);
        if (existing?.record.fingerprint === record.fingerprint && existing.host.snapshot().running) {
          this.syncErrors.delete(record.id);
          continue;
        }
        try {
          const running = await this.processes.start(record);
          this.dynamicTools.unregisterByPlugin(record.id);
          for (const tool of running.tools) {
            const name = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_");
            this.dynamicTools.register({
              id: `plugin:${record.id}:${name}`,
              name,
              description: tool.description ?? `Plugin tool ${tool.name}`,
              inputSchema: jsonSchemaToZod(tool.inputSchema as Record<string, unknown> | undefined),
              source: "plugin",
              pluginId: record.id,
              execute: async (args, context) => {
                this.recordDynamicToolCall(context.taskId, name);
                return this.processes.callTool(record.id, tool.name, args, context.taskId);
              }
            });
          }
          started.push(record.id);
          this.syncErrors.delete(record.id);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.syncErrors.set(record.id, message);
          errors.push({ pluginId: record.id, error: message });
          this.dynamicTools.unregisterByPlugin(record.id);
        }
      }
      if (record.manifest.kinds.includes("mcp-server")) {
        enabledMcp.add(record.id);
        try {
          await registerMcpTools(record, this.mcp, this.dynamicTools, (id, name) => this.recordDynamicToolCall(id, name));
          started.push(record.id);
          this.syncErrors.delete(record.id);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.syncErrors.set(record.id, message);
          errors.push({ pluginId: record.id, error: message });
        }
      }
    }
    for (const record of records) {
      if (!enabledMcp.has(record.id)) this.mcp.stopServer(record.id);
      if (!enabledChildPlugins.has(record.id)
        && record.runtime === "node-child"
        && !record.manifest.kinds.includes("model-provider")
        && !record.manifest.kinds.includes("dsh-plugin")) {
        await this.processes.stop(record.id);
      }
    }
    return { started, errors };
  }

  public decorate(record: PluginRecordView): PluginRecordView {
    return decorateRecord(record, {
      mcp: this.mcp, processes: this.processes, dynamicTools: this.dynamicTools,
      syncErrors: this.syncErrors, dshRuntime, providerRegistry
    });
  }

  public listWithRuntime(records = daemonDb.pluginRegistry.list()): PluginRecordView[] {
    return records.map((record) => this.decorate(record));
  }

  public skillSources(projectPath?: string, records = daemonDb.pluginRegistry.list()) {
    return this.skills.skillSources(projectPath, records);
  }

  public skillPrompt(records = daemonDb.pluginRegistry.list()) {
    return this.skills.skillPrompt(records);
  }

  public readSkill(pluginId: string, name: string) {
    return this.skills.readSkill(pluginId, name);
  }

  public readSkillResource(pluginId: string, name: string, resource: string) {
    return this.skills.readSkillResource(pluginId, name, resource);
  }

  public skillTools(taskId: string, projectPath?: string) {
    return this.skills.skillTools(taskId, projectPath);
  }

  private recordDynamicToolCall(taskId: string, name: string): void {
    if (!taskId) return;
    try { daemonDb.recordToolCall(taskId, name); } catch { /* 统计失败不影响工具执行 */ }
  }

  public dynamicCoreTools(taskId: string, allowed?: string[], context?: ToolTrace & { abortSignal?: AbortSignal }): Record<string, CoreTool> {
    const { abortSignal, ...trace } = context ?? {};
    if (!allowed) return this.dynamicTools.toCoreTools(taskId, abortSignal, trace);
    const registry = new DynamicToolRegistry();
    for (const name of new Set(allowed)) {
      // Qualified IDs are permissions. A lossy model-name conversion must never
      // turn a different plugin or tool into an authorized one.
      const tool = this.dynamicTools.get(name);
      if (tool) registry.register(tool);
    }
    return registry.toCoreTools(taskId, abortSignal, trace);
  }

  public async shutdown(): Promise<void> {
    await this.mcp.shutdown();
    await this.processes.shutdown();
    await dshRuntime.shutdown();
    this.dynamicTools.list().forEach((tool) => this.dynamicTools.unregisterByPlugin(tool.pluginId));
  }
}

export const pluginRuntime = new PluginRuntimeManager();
