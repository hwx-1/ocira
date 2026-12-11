import path from "node:path";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { PluginProcessHost } from "./host.js";
import { CapabilityBroker, type CapabilityRequest } from "./broker.js";

export interface RegisteredToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

interface ProcessEntry {
  host: PluginProcessHost;
  record: PluginRecordView;
  tools: RegisteredToolDescriptor[];
  stopping?: boolean;
}

/**
 * 通用 node-child 插件生命周期。每个插件独立进程；Daemon 能力只经 CapabilityBroker。
 * 当前不提供自动重启：崩溃后状态变 error，由用户显式 restart/重新启用，避免后台 crash loop。
 */
export class PluginProcessRegistry {
  private entries = new Map<string, ProcessEntry>();
  private readonly broker: CapabilityBroker;

  constructor() {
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
  public approvalHandler?: (request: {
    pluginId: string;
    permission: string;
    summary: string;
    params?: Record<string, unknown>;
  }) => Promise<boolean>;

  public async start(record: PluginRecordView, options: { nodeArgs?: string[]; nodePermissionArgs?: string[] } = {}): Promise<{ host: PluginProcessHost; tools: RegisteredToolDescriptor[] }> {
    await this.stop(record.id);
    const directory = record.source.root ?? path.dirname(record.source.manifestPath ?? "");
    const entry = record.manifest.entry
      ? (path.isAbsolute(record.manifest.entry) ? record.manifest.entry : path.resolve(directory, record.manifest.entry))
      : "";
    if (!entry) throw new Error("插件缺少运行入口");
    const host = new PluginProcessHost({
      pluginId: record.id,
      manifest: record.manifest,
      entry,
      cwd: directory,
      ...(options.nodeArgs ? { nodeArgs: options.nodeArgs } : {}),
      ...(options.nodePermissionArgs ? { nodePermissionArgs: options.nodePermissionArgs } : {}),
      adapter: {
        onCapability: async (request) => {
          if (!request.method.startsWith("capability.")) throw new Error("UNAUTHORIZED: 非法能力请求");
          const capability = request.method.slice("capability.".length) as CapabilityRequest["method"];
          // 每次读取最新登记授权；权限指纹变化后旧 plugin-version 授权由 broker 判定失效。
          const current = this.records?.get(record.id) ?? record;
          return this.broker.request({
            pluginId: record.id,
            manifest: current.manifest,
            grants: current.permissions,
            projectRoots: current.projectPath ? [current.projectPath] : []
          }, {
            method: capability,
            params: request.params && typeof request.params === "object"
              ? request.params as Record<string, unknown>
              : undefined
          });
        },
        onRegister: async (request) => {
          const params = request.params as { tools?: RegisteredToolDescriptor[] } | undefined;
          if (!Array.isArray(params?.tools)) throw new Error("REGISTER_INVALID: 仅支持 tools 数组");
          const tools = params.tools.filter((tool) => tool && typeof tool.name === "string" && tool.name.length <= 128);
          const entry = this.entries.get(record.id);
          if (entry) entry.tools = tools;
          return { registered: tools.length };
        },
        onExit: () => {
          const entry = this.entries.get(record.id);
          if (entry) entry.tools = [];
          if (entry?.stopping) return;
          this.onUnexpectedExit?.(record.id, host.snapshot().lastError ?? `插件进程退出 (${host.snapshot().lastExitCode ?? "unknown"})`);
        }
      }
    });
    await host.start();
    this.entries.set(record.id, { host, record, tools: [] });
    let tools: RegisteredToolDescriptor[] = [];
    try {
      const result = await host.call("plugin.tools.list", {}, 10_000) as { tools?: RegisteredToolDescriptor[] } | undefined;
      if (Array.isArray(result?.tools)) tools = result.tools;
    } catch {
      // 没有实现工具列表的纯事件/内核扩展仍可运行；不能把未知方法当成启动失败。
      tools = [];
    }
    const registered = this.entries.get(record.id);
    if (registered) registered.tools = tools;
    return { host, tools };
  }

  /** 由 PluginRuntimeManager 在每轮对账开始时更新，确保撤销授权立即生效。 */
  public records?: { get: (id: string) => PluginRecordView | undefined };
  public onUnexpectedExit?: (pluginId: string, error: string) => void;

  public async stop(pluginId: string): Promise<void> {
    const entry = this.entries.get(pluginId);
    if (!entry) return;
    entry.stopping = true;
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

  public async callTool(pluginId: string, name: string, args: unknown, taskId?: string): Promise<unknown> {
    const entry = this.entries.get(pluginId);
    if (!entry) throw new Error("插件未运行或已停用");
    return entry.host.call("plugin.tool.call", { name, args, taskId }, 60_000);
  }

  public async shutdown(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
  }
}
