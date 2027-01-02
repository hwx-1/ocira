import fs from "node:fs";
import { prepareAdapter } from "../plugin-runtime/adapter.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PluginProcessHost } from "../plugin-runtime/host.js";
import { normalizeInject } from "../plugin-kernel/service.js";
import { analyzeDshCompatibility, type DshPackageMetadata } from "./compat.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// The desktop build embeds the compiled Node adapter, not a TypeScript loader.
function childRuntime() {
  const source = (globalThis as { __ociraDshAdapter?: string }).__ociraDshAdapter;
  const js = path.join(here, "child-entry.js");
  return prepareAdapter(fs.existsSync(js) ? js : path.join(here, "child-entry.ts"), source);
}

export interface DshSkillEntry {
  name: string;
  description: string;
  content: string;
  tags?: string[];
}

export interface DshRuntimeEntry {
  host: PluginProcessHost;
  entry: string;
  tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
  skills: DshSkillEntry[];
}

export interface DshRuntimeOptions {
  /** 可选只读模型目录代理（仅返回脱敏元数据，不含任何密钥）。未配置时拒绝 llm/models inject。 */
  modelListProvider?: () => Promise<Array<{ id: string; name: string; source: string }>>;
}

export interface DshStartManifest extends DshPackageMetadata {
  entry: string;
  config?: unknown;
  env?: Record<string, string>;
  allowModelProxy?: boolean;
  permissions?: never[];
}

/** 每个 DSH 包一个独立子进程；在子进程内运行完整的 Harness 响应式上下文，但只开放白名单能力代理。 */
export class DshRuntime {
  private entries = new Map<string, DshRuntimeEntry>();
  private readonly options: DshRuntimeOptions;

  constructor(options: DshRuntimeOptions = {}) {
    this.options = options;
  }

  public async start(pluginId: string, manifest: DshStartManifest, onExit?: (error: string) => void): Promise<DshRuntimeEntry> {
    const compatibility = analyzeDshCompatibility(manifest);
    if (compatibility.status === "incompatible") {
      throw new Error(`DSH_INCOMPATIBLE: ${compatibility.reason}; missing=${compatibility.missingServices.join(",")}`);
    }
    const allowModelProxy = Boolean(manifest.allowModelProxy && this.options.modelListProvider);
    if (compatibility.status === "partial" && !allowModelProxy) {
      throw new Error(`DSH_INCOMPATIBLE: ${compatibility.reason}；模型服务尚未接入代理`);
    }
    await this.stop(pluginId);
    const normalizedInject = normalizeInject(manifest.inject);
    const child = childRuntime();
    const host = new PluginProcessHost({
      pluginId,
      manifest: {
        schemaVersion: 1,
        id: pluginId,
        name: pluginId,
        version: manifest.version ?? "0.0.0",
        description: "",
        kinds: ["dsh-plugin"],
        provides: ["tools"],
        runtime: "dsh-child",
        entry: manifest.entry,
        inject: [...normalizedInject.required, ...normalizedInject.optional],
        depends: [],
        apiVersion: "1.0.0",
        permissions: [],
        platforms: [],
        inferred: false,
        metadata: {}
      },
      entry: child.entry,
      packageCode: path.dirname(manifest.entry),
      ...(manifest.env && Object.keys(manifest.env).length ? { env: manifest.env } : {}),
      capabilities: allowModelProxy ? ["dsh.models.list"] : [],
      adapter: {
        onExit: (code, signal) => {
          const current = this.entries.get(pluginId);
          if (current?.host === host && !host.snapshot().stopRequested) onExit?.(`DSH 进程退出 (${code ?? signal})`);
        },
        onCapability: async (request) => {
          if (request.method === "dsh.models.list" && allowModelProxy && this.options.modelListProvider) {
            return this.options.modelListProvider();
          }
          throw new Error(`UNAUTHORIZED: DSH 子集未开放 Daemon 能力 ${request.method}`);
        }
      }
    });
    try {
      await host.start();
      await host.call("dsh.apply", {
        entry: host.codePath(manifest.entry),
        config: manifest.config,
        allowModelProxy
      }, 15_000);
      const [tools, skills] = await Promise.all([
        host.call("dsh.tool.list") as Promise<DshRuntimeEntry["tools"]>,
        host.call("dsh.skill.list") as Promise<DshSkillEntry[]>
      ]);
      const entry: DshRuntimeEntry = { host, entry: manifest.entry, tools, skills };
      this.entries.set(pluginId, entry);
      return entry;
    } catch (error) {
      await host.stop();
      throw error;
    } finally { child.cleanup(); }
  }

  public get(pluginId: string): DshRuntimeEntry | undefined {
    return this.entries.get(pluginId);
  }

  public runningIds(): string[] {
    return [...this.entries.keys()];
  }

  public async callTool(pluginId: string, name: string, args: unknown, taskId?: string): Promise<unknown> {
    const entry = this.entries.get(pluginId);
    if (!entry) throw new Error("DSH 插件未运行或已停用");
    return entry.host.call("dsh.tool.call", { name, args, taskId }, 60_000);
  }

  public async status(pluginId: string): Promise<{ cleanups: number; listeners: number; tools: number }> {
    const entry = this.entries.get(pluginId);
    if (!entry) throw new Error("DSH 插件未运行或已停用");
    return entry.host.call("dsh.status") as Promise<{ cleanups: number; listeners: number; tools: number }>;
  }

  public async inspect(pluginId: string): Promise<{
    harness: {
      root: unknown;
      services: string[];
      activeCount: number;
      pendingCount: number;
      errorCount: number;
    } | null;
    tools: string[];
    skills: DshSkillEntry[];
  }> {
    const entry = this.entries.get(pluginId);
    if (!entry) throw new Error("DSH 插件未运行或已停用");
    return entry.host.call("dsh.inspect") as Promise<{
      harness: {
        root: unknown;
        services: string[];
        activeCount: number;
        pendingCount: number;
        errorCount: number;
      } | null;
      tools: string[];
      skills: DshSkillEntry[];
    }>;
  }

  public async cleanup(pluginId: string): Promise<void> {
    const entry = this.entries.get(pluginId);
    if (!entry) throw new Error("DSH 插件未运行或已停用");
    await entry.host.call("dsh.cleanup");
  }

  public async emitEvent(pluginId: string, event: string, payload: unknown): Promise<unknown> {
    const entry = this.entries.get(pluginId);
    if (!entry) throw new Error("DSH 插件未运行或已停用");
    return entry.host.call("dsh.event.emit", { event, payload });
  }

  public async waterfall<T>(pluginId: string, event: string, value: T, ...args: unknown[]): Promise<T> {
    const entry = this.entries.get(pluginId);
    if (!entry) throw new Error("DSH 插件未运行或已停用");
    const response = await entry.host.call("dsh.event.waterfall", { event, value, args }) as { value: T };
    return response.value;
  }

  public async bail<T = unknown>(pluginId: string, event: string, ...args: unknown[]): Promise<T | undefined> {
    const entry = this.entries.get(pluginId);
    if (!entry) throw new Error("DSH 插件未运行或已停用");
    const response = await entry.host.call("dsh.event.bail", { event, args }) as { value: T | undefined };
    return response.value;
  }

  public async stop(pluginId: string): Promise<void> {
    const entry = this.entries.get(pluginId);
    if (!entry) return;
    this.entries.delete(pluginId);
    await entry.host.stop();
  }

  public async shutdown(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
  }
}

export const dshRuntime = new DshRuntime();
