import { resolvePluginEntry } from "./isolation.js";
import { randomUUID } from "node:crypto";
import type { PluginExecution } from "../tools/dynamic-registry.js";
import type { HostCapabilities, Invocation } from "./host-capabilities.js";
import type { ApprovalHandler } from "./broker.js";
import path from "node:path";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { PluginProcessHost } from "./host.js";
import { CapabilityBroker, availableCapabilities } from "./broker.js";
import { mcpAuthKey, readMcpConfigValues, resolveMcpStdioEnv } from "../mcp/oauth-store.js";

export interface RegisteredToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

interface ProcessEntry {
  host: PluginProcessHost;
  record: PluginRecordView;
  tools: RegisteredToolDescriptor[];
  calls: Map<string, Invocation & { controller: AbortController }>;
  stopping?: boolean;
  initialized?: boolean;
}

/**
 * 通用 node-child 插件生命周期。每个插件独立进程；Daemon 能力只经 CapabilityBroker。
 * 当前不提供自动重启：崩溃后状态变 error，由用户显式 restart/重新启用，避免后台 crash loop。
 */
export class PluginProcessRegistry {
  private entries = new Map<string, ProcessEntry>();
  private readonly broker: CapabilityBroker;

  constructor(
    private readonly invalidated?: (id: string, reason: string) => void,
    private readonly publish?: (record: PluginRecordView, tools: RegisteredToolDescriptor[]) => void
  ) {
    this.broker = new CapabilityBroker(
      async (request) => {
        if (!this.approvalHandler) return false;
        return this.approvalHandler(request);
      },
      (entry) => {
        try {
          // 审计由 ws-server 注入的 sink 转发；未注入时不打印可能含参数的日志。
          this.auditSink?.(entry);
        } catch {
          // 审计失败不改变授权结果。
        }
      }
    );
  }

  public auditSink?: (entry: {
    pluginId: string;
    permission?: string;
    decision: "allowed" | "denied" | "approved" | "rejected" | "recorded";
    summary: string;
    metadata?: Record<string, unknown>;
  }) => void;

  /** 由 ws-server 注入真实人工审批；未注入时默认拒绝。 */
  public approvalHandler?: ApprovalHandler;
  public capabilities?: HostCapabilities;

  private invalidate(entry: ProcessEntry) {
    for (const call of entry.calls.values()) call.controller.abort();
    entry.calls.clear();
    this.broker.clear(entry.record.id);
    this.capabilities?.clear(entry.record.id);
  }

  public async start(record: PluginRecordView): Promise<{ host: PluginProcessHost; tools: RegisteredToolDescriptor[] }> {
    await this.stop(record.id);
    const directory = record.source.root ?? (record.source.manifestPath ? path.dirname(record.source.manifestPath) : "");
    const entry = resolvePluginEntry(directory, record.manifest.entry);
    const currentRecord = () => this.records ? this.records.get(record.id) : record;
    const valid = (current?: PluginRecordView) => !!current?.enabled && current.trusted && current.fingerprint === record.fingerprint;
    const pluginKey = mcpAuthKey({ pluginId: record.id });
    const vaultEnv = resolveMcpStdioEnv(undefined, record.id);
    const pluginConfig = readMcpConfigValues(pluginKey);
    const runtimeEnv: Record<string, string> = { ...vaultEnv };
    for (const field of record.manifest.configSchema ?? []) {
      const rawVal = (field.type === "secret" ? vaultEnv[field.envKey ?? field.key] : undefined)
        ?? pluginConfig[field.key]
        ?? (field.defaultValue !== undefined ? String(field.defaultValue) : undefined);
      if (rawVal !== undefined && field.envKey && /^[A-Za-z_][A-Za-z0-9_]*$/.test(field.envKey)) {
        const val = String(rawVal).trim();
        if (val) runtimeEnv[field.envKey] = val;
      }
    }
    const host: PluginProcessHost = new PluginProcessHost({
      pluginId: record.id,
      capabilities: availableCapabilities(record.manifest, this.capabilities),
      manifest: record.manifest,
      entry,
      ...(Object.keys(runtimeEnv).length ? { env: runtimeEnv } : {}),
      ...(Object.keys(pluginConfig).length ? { pluginConfig } : {}),
      adapter: {
        onCapability: async (request) => {
          // 每次读取最新登记授权；权限指纹变化后旧 plugin-version 授权由 broker 判定失效。
          const current = currentRecord();
          if (!current || !valid(current)) throw new Error("UNAUTHORIZED: 插件已停用或授权失效");
          const entry = this.entries.get(record.id);
          const invocation = request.correlationId ? entry?.calls.get(request.correlationId) : undefined;
          if (entry?.host !== host || (request.correlationId !== undefined && !invocation)) {
            throw new Error("UNAUTHORIZED: 调用已结束或关联标识无效");
          }
          invocation?.abortSignal.throwIfAborted();
          return this.broker.request({
            host: this.capabilities,
            invocation,
            pluginId: record.id,
            manifest: current.manifest,
            grants: current.permissions,
            fingerprint: current.fingerprint,
            pluginRoot: directory,
            current: () => {
              const latest = currentRecord();
              return !invocation?.abortSignal.aborted && valid(latest) && this.entries.get(record.id)?.host === host &&
                JSON.stringify(latest?.permissions) === JSON.stringify(current.permissions);
            },
            projectRoots: [current.projectPath, current.source.projectPath].filter((root): root is string => !!root)
          }, {
            method: request.method,
            params: request.params && typeof request.params === "object"
              ? request.params as Record<string, unknown>
              : undefined
          });
        },
        onRegister: async (request) => {
          const params = request.params as { tools?: RegisteredToolDescriptor[] } | undefined;
          if (!Array.isArray(params?.tools)) throw new Error("REGISTER_INVALID: 仅支持 tools 数组");
          const entry = this.entries.get(record.id);
          if (!entry || entry.host !== host || !valid(currentRecord())) throw new Error("REGISTER_INVALID: 插件实例已失效");
          if (params.tools.some(tool => !tool || typeof tool.name !== "string" || !tool.name.trim() || tool.name.length > 128)) {
            throw new Error("REGISTER_INVALID: 工具名无效");
          }
          // During hello retain the offered list for initial discovery. Later
          // updates must commit to the host catalog before acknowledging them.
          if (entry.initialized) {
            if (!this.publish) throw new Error("UNAVAILABLE: 当前宿主未接入动态注册");
            this.publish(record, params.tools);
          }
          entry.tools = params.tools;
          return { registered: params.tools.length };
        },
        onExit: () => {
          const entry = this.entries.get(record.id);
          if (!entry || entry.host !== host) return;
          this.invalidate(entry);
          entry.tools = [];
          if (entry?.stopping) return;
          const reason = host.snapshot().lastError ?? `插件进程退出 (${host.snapshot().lastExitCode ?? "unknown"})`;
          this.invalidated?.(record.id, reason);
          this.onUnexpectedExit?.(record.id, reason);
        }
      }
    });
    this.entries.set(record.id, { host, record, tools: [], calls: new Map() });
    try { await host.start(); }
    catch (error) { await this.stop(record.id); throw error; }
    let tools = this.entries.get(record.id)?.tools ?? [];
    try {
      const result = await host.call("plugin.tools.list", {}, 10_000) as { tools?: RegisteredToolDescriptor[] } | undefined;
      if (Array.isArray(result?.tools)) tools = result.tools;
    } catch {
      // 没有实现工具列表的纯事件/内核扩展仍可运行；不能把未知方法当成启动失败。
    }
    const registered = this.entries.get(record.id);
    if (registered) {
      registered.tools = tools;
      registered.initialized = true;
    }
    return { host, tools };
  }

  /** 由 PluginRuntimeManager 在每轮对账开始时更新，确保撤销授权立即生效。 */
  public records?: { get: (id: string) => PluginRecordView | undefined };
  public onUnexpectedExit?: (pluginId: string, error: string) => void;

  public async stop(pluginId: string): Promise<void> {
    const entry = this.entries.get(pluginId);
    if (!entry) return;
    entry.stopping = true;
    this.invalidate(entry);
    this.entries.delete(pluginId);
    await entry.host.stop();
  }

  public get(pluginId: string): ProcessEntry | undefined {
    return this.entries.get(pluginId);
  }

  public list(): Array<{ pluginId: string; host: PluginProcessHost; tools: RegisteredToolDescriptor[] }> {
    return [...this.entries.entries()].map(([pluginId, entry]) => ({
      pluginId,
      host: entry.host,
      tools: entry.tools
    }));
  }

  public async callTool(pluginId: string, name: string, args: unknown, taskId?: string, execution: PluginExecution = {}): Promise<unknown> {
    const entry = this.entries.get(pluginId);
    if (!entry) throw new Error("插件未运行或已停用");
    execution.abortSignal?.throwIfAborted();
    if (!taskId) return entry.host.call("plugin.tool.call", { name, args }, 60_000);
    // An opaque, single-call token is meaningful only inside this process generation.
    const correlationId = randomUUID();
    const controller = new AbortController();
    const abortSignal = execution.abortSignal ? AbortSignal.any([execution.abortSignal, controller.signal]) : controller.signal;
    entry.calls.set(correlationId, { ...execution, taskId, controller, abortSignal });
    try {
      return await entry.host.call("plugin.tool.call", { name, args, taskId }, 60_000, correlationId, abortSignal);
    } finally {
      entry.calls.delete(correlationId);
      controller.abort();
    }
  }

  public async shutdown(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
  }
}
