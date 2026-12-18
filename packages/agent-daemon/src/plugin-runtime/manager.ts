import fs from "node:fs";
import path from "node:path";
import type { CoreTool } from "ai";
import type { PluginRecordView, PluginRuntimeState } from "@myagent/protocol-sdk/plugin-kernel";
import { daemonDb } from "../db/sqlite.js";
import { listEnabledSkills, buildSkillSources, visibleSkillRecord, skillPage, readSkill, readSkillResource, type SkillDefinition } from "../skills/catalog.js";
import { fitContextSources } from "../model-pool/context-sources.js";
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
  /** 由 ws-server 注入真实人工审批；未注入时所有非明确只读操作默认拒绝。 */
  public mcpApprovalHandler?: (request: {
    pluginId: string; serverName: string; toolName: string; args: unknown; readOnly: boolean;
    taskId?: string; riskLevel?: "medium" | "high";
  }) => Promise<boolean>;
  /** 任务内 MCP 调用事件由 ws-server 持久化并广播；默认丢弃不影响执行。 */
  public mcpToolEventHandler?: (event: {
    taskId: string; pluginId: string; serverName: string; toolName: string;
    phase: "started" | "completed" | "failed" | "denied";
    args?: unknown; result?: unknown; error?: string; durationMs?: number;
  }) => void;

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

  private skills = new Map<string, SkillDefinition>();
  private syncErrors = new Map<string, string>();
  private synced = false;

  /** 根据数据库中的启用记录对账：启动新 MCP、移除停用来源、更新 Skill 索引。 */
  public async sync(records = daemonDb.pluginRegistry.list()): Promise<{ started: string[]; errors: Array<{ pluginId: string; error: string }> }> {
    const started: string[] = [];
    const errors: Array<{ pluginId: string; error: string }> = [];
    const enabledMcp = new Set<string>();
    const enabledChildPlugins = new Set<string>();
    const currentIds = new Set(records.map((record) => record.id));
    this.skills.clear();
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
      if (record.manifest.kinds.includes("skill")) {
        const skill = listEnabledSkills([record])[0];
        if (skill) this.skills.set(skill.name, skill);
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
          const config = this.mcpConfigFromRecord(record);
          const tools = await this.mcp.startServer(config);
          this.dynamicTools.unregisterByPlugin(record.id);
          for (const tool of tools) {
            this.dynamicTools.register({
              id: tool.qualifiedId,
              name: tool.name,
              description: tool.description ?? `MCP tool ${tool.name}`,
              inputSchema: jsonSchemaToZod(tool.inputSchema),
              source: "mcp",
              pluginId: record.id,
              readOnly: tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true,
              execute: async (args, context) => {
                this.recordDynamicToolCall(context.taskId, tool.modelFunctionName);
                const result = await this.mcp.callTool(tool.qualifiedId, args, {
                  taskId: context.taskId,
                  riskLevel: tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true ? "medium" : "high",
                  abortSignal: context.abortSignal
                });
                return result;
              }
            });
          }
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
    this.synced = true;
    return { started, errors };
  }

  /** 把进程/工具真实状态附加到只读记录；数据库仍只保存用户偏好与登记事实。 */
  public decorate(record: PluginRecordView): PluginRecordView {
    if (record.manifest.kinds.includes("mcp-server")) {
      const status = this.mcp.status(record.id);
      const syncError = this.syncErrors.get(record.id);
      const lastError = status?.lastError ?? syncError;
      const tools = this.dynamicTools.list().filter((tool) => tool.pluginId === record.id).length;
      const runtimeState: PluginRuntimeState = {
        status: status?.status === "running" ? "running"
          : status?.status === "error" || syncError ? "error"
            : status?.status === "starting" ? "enabled"
              : record.enabled ? "enabled" : "disabled",
        toolCount: tools,
        restartCount: 0,
        ...(status?.pid ? { pid: status.pid } : {}),
        ...(lastError ? { lastError: lastError.slice(0, 2000) } : {})
      };
      return { ...record, status: record.enabled ? runtimeState.status : "disabled", runtimeState };
    }
    if (record.manifest.kinds.includes("dsh-plugin")) {
      const running = dshRuntime.get(record.id);
      const runtimeState: PluginRuntimeState = {
        status: running ? "running" : record.enabled ? (this.syncErrors.has(record.id) ? "error" : "enabled") : "disabled",
        toolCount: running?.tools.length ?? this.dynamicTools.list().filter((t) => t.pluginId === record.id).length,
        restartCount: 0,
        ...(this.syncErrors.get(record.id) ? { lastError: this.syncErrors.get(record.id)!.slice(0, 2000) } : {}),
        ...(running?.host.snapshot().pid ? { pid: running.host.snapshot().pid } : {})
      };
      return { ...record, status: runtimeState.status, runtimeState };
    }
    if (record.runtime === "node-child"
      && !record.manifest.kinds.includes("model-provider")
      && !record.manifest.kinds.includes("dsh-plugin")) {
      const running = this.processes.get(record.id);
      const snapshot = running?.host.snapshot();
      const syncError = this.syncErrors.get(record.id) ?? snapshot?.lastError;
      const runtimeState: PluginRuntimeState = {
        status: running && snapshot?.running ? "running" : record.enabled ? (syncError ? "error" : "enabled") : "disabled",
        toolCount: running?.tools.length ?? this.dynamicTools.list().filter((tool) => tool.pluginId === record.id).length,
        restartCount: snapshot?.restartCount ?? 0,
        ...(snapshot?.pid ? { pid: snapshot.pid } : {}),
        ...(snapshot?.startedAt ? { startedAt: snapshot.startedAt } : {}),
        ...(snapshot?.lastExitCode !== undefined && snapshot.lastExitCode !== null ? { lastExitCode: snapshot.lastExitCode } : {}),
        ...(syncError ? { lastError: syncError.slice(0, 2000) } : {})
      };
      return { ...record, status: runtimeState.status, runtimeState };
    }
    if (record.manifest.kinds.includes("model-provider")) {
      const provider = providerRegistry.list().find((entry) => entry.providerId === record.id);
      const healthy = provider?.child.healthy === true;
      const runtimeState: PluginRuntimeState = {
        status: provider?.enabled && healthy ? "running" : record.enabled && provider ? "error" : record.enabled ? "enabled" : "disabled",
        toolCount: 0,
        restartCount: 0,
        ...(provider?.child.pid ? { pid: provider.child.pid } : {}),
        ...(provider?.lastError ? { lastError: provider.lastError.slice(0, 2000) } : {})
      };
      return { ...record, status: runtimeState.status, runtimeState };
    }
    if (record.manifest.kinds.includes("skill") && record.enabled) {
      return { ...record, status: "enabled", runtimeState: { status: "enabled", toolCount: 0, restartCount: 0 } };
    }
    return record;
  }

  public listWithRuntime(records = daemonDb.pluginRegistry.list()): PluginRecordView[] {
    return records.map((record) => this.decorate(record));
  }

  public skillSources(projectPath?: string, records = daemonDb.pluginRegistry.list()) {
    return buildSkillSources(listEnabledSkills(records.filter(record => visibleSkillRecord(record, projectPath))));
  }

  public skillPrompt(records = daemonDb.pluginRegistry.list()): string {
    const sources = this.skillSources(undefined, records);
    return sources.length ? fitContextSources({
      sources, system: "", window: 8192, messages: [], tools: []
    }).system : "";
  }

  public readSkill(pluginId: string, name: string): { content: string; path: string } {
    try {
      const record = daemonDb.pluginRegistry.get(pluginId);
      if (!record?.enabled) throw new Error("Skill 插件未启用或已撤销信任");
      const skill = listEnabledSkills([record]).find((candidate) => candidate.name === name);
      if (!skill) throw new Error(`Skill 不存在或已停用: ${name}`);
      return readSkill(skill);
    } catch (error) {
      this.auditSkillDenial(pluginId, name, error);
      throw error;
    }
  }

  public readSkillResource(pluginId: string, name: string, resource: string): { content: string; path: string } {
    try {
      const record = daemonDb.pluginRegistry.get(pluginId);
      if (!record?.enabled) throw new Error("Skill 插件未启用或已撤销信任");
      const skill = listEnabledSkills([record]).find((candidate) => candidate.name === name);
      if (!skill) throw new Error(`Skill 不存在或已停用: ${name}`);
      return readSkillResource(skill, resource);
    } catch (error) {
      this.auditSkillDenial(pluginId, name, error, resource);
      throw error;
    }
  }

  private recordDynamicToolCall(taskId: string, name: string): void {
    if (!taskId) return;
    try { daemonDb.recordToolCall(taskId, name); } catch { /* 统计失败不影响工具执行 */ }
  }

  private auditSkillDenial(pluginId: string, name: string, error: unknown, resource?: string): void {
    try {
      const reason = error instanceof Error ? error.message : String(error);
      daemonDb.pluginRegistry.audit({
        pluginId,
        action: "tool_called",
        decision: "denied",
        summary: `Skill 读取被拒绝（${name}${resource ? `, ${resource.slice(0, 120)}` : ""}）: ${reason}`.slice(0, 2000)
      });
    } catch {
      // 审计故障不能把原始安全拒绝替换成另一个错误。
    }
  }

  /** Skill 读取工具本身是内置插件工具；任何任务都可调用，但只能读已启用项。 */
  public skillTools(taskId: string, projectPath?: string): Record<string, CoreTool> {
    const check = (pluginId: string, name: string) => {
      const record = daemonDb.pluginRegistry.get(pluginId);
      if (!record || !visibleSkillRecord(record, projectPath)) {
        const error = new Error("当前任务无权读取此 Skill");
        this.auditSkillDenial(pluginId, name, error);
        throw error;
      }
    };
    // 使用动态注册表统一转换，避免每个执行入口各写一套 schema。
    const registry = new DynamicToolRegistry();
    registry.register({
      id: "skill:host:read",
      name: "skill.read",
      description: "分页读取已启用 Skill。用返回的 nextOffset 续读，null 表示结束；不可擅自运行脚本。",
      inputSchema: jsonSchemaToZod({
        type: "object",
        properties: { pluginId: { type: "string" }, name: { type: "string" }, offset: { type: "integer" } },
        required: ["pluginId", "name"]
      }),
      source: "skill",
      pluginId: "host",
      execute: async (args, context) => {
        const input = args as { pluginId: string; name: string; offset?: number };
        check(input.pluginId, input.name);
        this.recordDynamicToolCall(context.taskId, "skill.read");
        return skillPage(this.readSkill(String(input.pluginId), String(input.name)), input.offset);
      }
    });
    registry.register({
      id: "skill:host:readResource",
      name: "skill.readResource",
      description: "分页读取 Skill 包内参考文本；resource 为包内相对路径，使用 nextOffset 续读。",
      inputSchema: jsonSchemaToZod({
        type: "object",
        properties: { pluginId: { type: "string" }, name: { type: "string" }, resource: { type: "string" }, offset: { type: "integer" } },
        required: ["pluginId", "name", "resource"]
      }),
      source: "skill",
      pluginId: "host",
      execute: async (args, context) => {
        const input = args as { pluginId: string; name: string; resource: string; offset?: number };
        check(input.pluginId, input.name);
        this.recordDynamicToolCall(context.taskId, "skill.readResource");
        return skillPage(this.readSkillResource(String(input.pluginId), String(input.name), String(input.resource)), input.offset);
      }
    });
    return registry.toCoreTools(taskId);
  }

  public dynamicCoreTools(taskId: string, allowed?: string[]): Record<string, CoreTool> {
    if (!allowed) return this.dynamicTools.toCoreTools(taskId);
    const registry = new DynamicToolRegistry();
    for (const name of allowed) {
      const normalized = name.replaceAll(".", "_").replace(/[^a-zA-Z0-9_-]/g, "_");
      const tool = this.dynamicTools.get(name)
        ?? this.dynamicTools.list().find((candidate) => candidate.name === name
          || candidate.id === name
          || candidate.id.replaceAll(".", "_").replace(/[^a-zA-Z0-9_-]/g, "_") === normalized);
      // 同一工具可能同时以限定 ID 与函数名出现在旧专家配置中，去重避免重复注册抛错。
      if (tool && !registry.get(tool.id)) registry.register(tool);
    }
    return registry.toCoreTools(taskId);
  }

  public async shutdown(): Promise<void> {
    await this.mcp.shutdown();
    await this.processes.shutdown();
    await dshRuntime.shutdown();
    this.dynamicTools.list().forEach((tool) => this.dynamicTools.unregisterByPlugin(tool.pluginId));
    this.skills.clear();
    this.synced = false;
  }

  private mcpConfigFromRecord(record: PluginRecordView) {
    const metadata = record.manifest.metadata as Record<string, unknown>;
    const server = (metadata.mcpServer ?? metadata.server ?? {}) as Record<string, unknown>;
    const command = String(server.command ?? metadata.command ?? "");
    if (!command) throw new Error("MCP 配置缺少 command（HTTP/SSE 尚未在 stdio 管理器中实现）");
    const rawArgs = Array.isArray(server.args) ? server.args : Array.isArray(metadata.args) ? metadata.args : [];
    const args = rawArgs.map(String);
    const configPath = typeof metadata.configPath === "string" ? metadata.configPath : record.source.manifestPath;
    let env: Record<string, string> = {};
    if (configPath && fs.existsSync(configPath) && configPath.toLowerCase().endsWith(".json")) {
      const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
      const servers = (raw.mcpServers ?? raw.servers ?? (isRecord(raw.mcp) && raw.mcp.servers)) as Record<string, unknown> | undefined;
      const selected = servers?.[record.name] as Record<string, unknown> | undefined;
      if (!selected) throw new Error("原 MCP 配置中的 server 已消失，请重新扫描");
      if (String(selected.command ?? selected.executable ?? "") !== command) {
        throw new Error("MCP 启动命令在确认后发生变化，已阻止启动并要求重新授权");
      }
      const currentArgs = Array.isArray(selected.args) ? selected.args.map(String) : [];
      if (JSON.stringify(currentArgs) !== JSON.stringify(args)) {
        throw new Error("MCP 启动参数在确认后发生变化，已阻止启动并要求重新授权");
      }
      if (isRecord(selected.env)) env = Object.fromEntries(Object.entries(selected.env).map(([key, value]) => [key, String(value)]));
      else if (isRecord(selected.environment)) env = Object.fromEntries(Object.entries(selected.environment).map(([key, value]) => [key, String(value)]));
    } else if (server.env && typeof server.env === "object") {
      // 仅兼容用户显式安装清单中的明文 env；扫描器派生记录不会保存秘密值。
      env = server.env as Record<string, string>;
    }
    return {
      pluginId: record.id,
      name: String(server.name ?? record.name),
      command,
      args,
      cwd: typeof server.cwd === "string" ? server.cwd : typeof metadata.cwd === "string" ? metadata.cwd : record.source.root,
      env,
      pluginVersion: record.fingerprint,
      timeoutMs: typeof server.timeoutMs === "number" ? server.timeoutMs : undefined
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export const pluginRuntime = new PluginRuntimeManager();
