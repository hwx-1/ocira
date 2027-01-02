import { resolvePluginEntry } from "./isolation.js";
import type { PluginExecution } from "../tools/dynamic-registry.js";
import { assertLaunchPermissions, launchValues } from "../plugin-registry/activation.js";
import type { RetrievalQuery } from "../rag/hybrid.js";
import { pluginToolId } from "../tools/identity.js";
import type { DynamicToolDefinition } from "../tools/dynamic-registry.js";
import type { RegisteredToolDescriptor } from "./process-registry.js";
import { registerMcpTools } from "./mcp-registration.js";
import { SkillAccess } from "./skill-access.js";
import { decorateRecord } from "./status.js";
import type { McpApprovalHandler, McpToolEventSink } from "../mcp/types.js";
import path from "node:path";
import fs from "node:fs";
import type { CoreTool } from "ai";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { daemonDb } from "../db/sqlite.js";
import { McpManager } from "../mcp/registry.js";
import { providerRegistry } from "../model-provider-runtime/global.js";
import { dshRuntime } from "../dsh/runtime.js";
import { mcpAuthKey, readMcpConfigValues, resolveMcpStdioEnv } from "../mcp/oauth-store.js";
import { PluginProcessRegistry } from "./process-registry.js";
import { jsonSchemaToZod, DynamicToolRegistry } from "./tool-registry.js";

function registrationKey(record: PluginRecordView) {
  return JSON.stringify([record.fingerprint, record.permissions, record.source.root, record.runtime, record.kinds]);
}

function matchesWorkspace(record: PluginRecordView, projectPath?: string) {
  const roots = [record.projectPath, record.source.projectPath].filter((root): root is string => !!root);
  if (!roots.length) return !record.source.kind.startsWith("project-");
  return !!projectPath && roots.every(root => path.resolve(root) === path.resolve(projectPath));
}

/**
 * Daemon 进程内的插件能力协调器。
 * 第三方代码仍由 McpManager/PluginProcessHost 独立进程运行；本类只处理已登记记录、
 * Skill 文本和工具描述，不持有插件 Node 上下文。
 */
export class PluginRuntimeManager {
  readonly dynamicTools = new DynamicToolRegistry();
  private invalidate(id: string, reason: string) {
    this.dynamicTools.unregisterByPlugin(id);
    this.active.delete(id);
    this.syncErrors.set(id, reason);
  }

  readonly processes = new PluginProcessRegistry(
    (id, reason) => this.invalidate(id, reason),
    (record, tools) => this.registerTools(record, tools, false)
  );
  /** 由传输层注入人工审批，未注入时拒绝调用。 */
  public mcpApprovalHandler?: McpApprovalHandler;
  public mcpToolEventHandler?: McpToolEventSink;
  /** 由传输层注入浏览器打开桥，供需要 OAuth 2.1 的插件级 HTTP MCP 在桌面端一键授权。 */
  public mcpOpenBrowser?: (info: { serverName: string; url: string; endpoint: string }) => void | Promise<void>;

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
    (pluginId, error) => this.invalidate(pluginId, error),
    (event) => this.mcpToolEventHandler?.(event)
  );

  private readonly skills = new SkillAccess(() => daemonDb.pluginRegistry, (id, name) => this.recordDynamicToolCall(id, name));
  private readonly syncErrors = new Map<string, string>();

  private pending = Promise.resolve();
  private readonly active = new Map<string, string>();

  /** Serialize publication, revocation, teardown and reconciliation. Downloads
   * and scans happen outside the queue. A failed operation cannot poison it. */
  public exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.pending.then(operation);
    this.pending = task.then(() => undefined, () => undefined);
    return task;
  }

  public sync(records?: PluginRecordView[]) {
    return this.exclusive(() => this.reconcile(records));
  }

  /** Called only from the lifecycle queue. Remove visibility before any await. */
  public async retire(id: string, retainProvider = false) {
    this.active.delete(id);
    this.syncErrors.delete(id);
    this.dynamicTools.unregisterByPlugin(id);
    this.mcp.stopServer(id);
    await this.processes.stop(id);
    if (dshRuntime.runningIds().includes(id)) await dshRuntime.stop(id);
    const provider = providerRegistry.list().find(item => item.providerId === id);
    if (provider && !retainProvider) await providerRegistry.unregister(id);
    else if (provider?.enabled) await providerRegistry.setEnabled(id, false);
  }

  public async reconcile(records = daemonDb.pluginRegistry.list(), only?: ReadonlySet<string>) {
    this.processes.records = daemonDb.pluginRegistry;
    const started: string[] = [];
    const errors: Array<{ pluginId: string; error: string }> = [];
    const current = new Map(records.map(item => [item.id, item]));
    const live = new Set([
      ...this.active.keys(), ...this.syncErrors.keys(), ...this.mcp.serverIds(), ...dshRuntime.runningIds(),
      ...this.processes.list().map(p => p.pluginId), ...this.dynamicTools.list().map(t => t.pluginId),
      ...providerRegistry.list().map(p => p.providerId)
    ]);
    for (const id of live) {
      if (only && !only.has(id)) continue;
      const record = current.get(id);
      if (!record?.enabled || !record.trusted) await this.retire(id, record?.kinds.includes("model-provider"));
    }
    for (const record of records) {
      const { id, manifest } = record;
      if ((only && !only.has(id)) || !record.enabled || !record.trusted) continue;
      const provider = manifest.kinds.includes("model-provider");
      const dsh = manifest.kinds.includes("dsh-plugin");
      const mcp = manifest.kinds.includes("mcp-server");
      if (!provider && !dsh && !mcp && record.runtime !== "node-child") continue;
      const key = registrationKey(record);
      const authorized = () => {
        const live = daemonDb.pluginRegistry.get(id);
        return !!live?.enabled && live.trusted && registrationKey(live) === key;
      };
      try {
        assertLaunchPermissions(record);
        if ([mcp, provider, dsh].filter(Boolean).length > 1) throw new Error("一个插件只能选择一种执行后端");
        // MCP revalidates its source before reusing an existing connection.
        if (this.active.get(id) === key && !mcp && this.decorate(record).runtimeState?.status === "running") continue;
        if (this.active.get(id) !== key && live.has(id)) await this.retire(id);
        const root = record.source.root ?? (record.source.manifestPath ? path.dirname(record.source.manifestPath) : "");
        const directory = mcp ? root : fs.realpathSync(root);
        const entry = provider || dsh ? resolvePluginEntry(directory, manifest.entry) : "";
        if (mcp) {
          await registerMcpTools(
            record,
            this.mcp,
            this.dynamicTools,
            (task, name) => this.recordDynamicToolCall(task, name),
            authorized,
            { openBrowser: this.mcpOpenBrowser }
          );
        } else if (provider) {
          await providerRegistry.register({
            providerId: id, entry, readRoots: [directory],
            upstream: { hosts: launchValues(record, "network"), current: authorized },
            ...(manifest.metadata.providerOptions !== undefined ? { providerConfig: manifest.metadata.providerOptions } : {})
          });
        } else {
          const pluginKey = mcpAuthKey({ pluginId: id });
          const vaultEnv = resolveMcpStdioEnv(undefined, id);
          const configValues = readMcpConfigValues(pluginKey);
          const running = dsh
            ? await dshRuntime.start(id, {
                entry,
                inject: (manifest.metadata.dsh as { inject?: string[] } | undefined)?.inject ?? manifest.inject,
                ...(Object.keys(configValues).length ? { config: configValues } : {}),
                ...(Object.keys(vaultEnv).length ? { env: vaultEnv } : {})
              }, reason => this.invalidate(id, reason))
            : await this.processes.start(record);
          if (!running.host.snapshot().running) throw new Error("插件在注册完成前已退出");
          this.registerTools(record, running.tools, dsh);
        }
        this.active.set(id, key);
        this.syncErrors.delete(id);
        started.push(id);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.retire(id, provider);
        this.syncErrors.set(id, message);
        try {
          daemonDb.pluginRegistry.audit({ pluginId: id, action: "runtime_error", decision: "denied",
            summary: "插件启动或注册失败", metadata: { runtime: record.runtime, version: record.version } });
        } catch { /* Report the original runtime error. */ }
        errors.push({ pluginId: id, error: message });
      }
    }
    return { started, errors };
  }

  private registerTools(record: PluginRecordView, tools: RegisteredToolDescriptor[], dsh: boolean) {
    const pluginId = record.id;
    if (!tools.length && (record.provides.includes("tools") || record.kinds.includes("tool"))) {
      throw new Error("插件声明提供工具，但未返回任何工具");
    }
    this.dynamicTools.replace(pluginId, tools.map(tool => {
      if (typeof tool?.name !== "string" || !tool.name.trim() || tool.name.length > 128) throw new Error("插件工具名无效");
      const name = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_");
      const id = pluginToolId(pluginId, name);
      const definition: DynamicToolDefinition = {
        id, name, description: tool.description ?? `Plugin tool ${tool.name}`,
        inputSchema: jsonSchemaToZod(tool.inputSchema as Record<string, unknown> | undefined),
        source: "plugin", pluginId,
        execute: async (args, context) => {
          const current = daemonDb.pluginRegistry.get(pluginId);
          if (this.dynamicTools.get(id) !== definition || !current?.enabled || !current.trusted ||
            current.fingerprint !== record.fingerprint) throw new Error("插件授权或运行实例已变化，请重新选择工具");
          if (!matchesWorkspace(current) && !matchesWorkspace(current, daemonDb.getTask(context.taskId)?.workspacePath)) {
            throw new Error("插件不属于当前任务工作区");
          }
          this.recordDynamicToolCall(context.taskId, name);
          return dsh
            ? dshRuntime.callTool(pluginId, tool.name, args, context.taskId)
            : this.processes.callTool(pluginId, tool.name, args, context.taskId, context);
        }
      };
      return definition;
    }));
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

  public skillSources(projectPath?: string, records = daemonDb.pluginRegistry.list(), query?: string | RetrievalQuery) {
    return this.skills.skillSources(projectPath, records, query);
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

  /** Check the stable workspace (never a temporary worktree), trust and the
   * running registration version for both direct and discovered tools. */
  public registeredMcpTools(projectPath?: string) {
    const running = this.mcp.listTools();
    if (!running.length) return [];
    const plugins = new Set(daemonDb.pluginRegistry.list().filter(record => {
      if (!record.enabled || !record.trusted || !record.manifest.kinds.includes("mcp-server")) return false;
      const current = this.mcp.status(record.id);
      if (!current?.running || current.version !== record.fingerprint) return false;
      if (this.active.get(record.id) !== registrationKey(record)) return false;
      return matchesWorkspace(record, projectPath);
    }).map(record => record.id));
    return running.filter(item => plugins.has(item.pluginId) && this.dynamicTools.get(item.qualifiedId)?.pluginId === item.pluginId);
  }

  public dynamicCoreTools(taskId: string, allowed?: string[], context?: PluginExecution, projectPath?: string): Record<string, CoreTool> {
    const { abortSignal, getTools, ...trace } = context ?? {};
    const registry = new DynamicToolRegistry();
    for (const name of new Set(allowed ?? this.dynamicTools.list().map(tool => tool.id))) {
      // Qualified IDs are permissions. A lossy model-name conversion must never
      // turn a different plugin or tool into an authorized one.
      const tool = this.dynamicTools.get(name);
      if (!tool) continue;
      if (tool.source === "plugin" || tool.source === "mcp") {
        const record = daemonDb.pluginRegistry.get(tool.pluginId);
        if (!record?.enabled || !record.trusted || !matchesWorkspace(record, projectPath)) continue;
      }
      registry.register(tool);
    }
    return registry.toCoreTools(taskId, abortSignal, trace, getTools);
  }

  public async shutdown(): Promise<void> {
    await this.exclusive(async () => {
      this.active.clear();
      this.syncErrors.clear();
      await this.mcp.shutdown();
      await this.processes.shutdown();
      await dshRuntime.shutdown();
      this.dynamicTools.list().forEach((tool) => this.dynamicTools.unregisterByPlugin(tool.pluginId));
    });
  }
}

export const pluginRuntime = new PluginRuntimeManager();
