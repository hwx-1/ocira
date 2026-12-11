import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PluginProcessHost } from "../plugin-runtime/host.js";
import { analyzeDshCompatibility, type DshPackageMetadata } from "./compat.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const childEntry = path.join(here, "child-entry.ts");

function resolveTsxImport(): string {
  try {
    return createRequire(import.meta.url).resolve("tsx");
  } catch {
    throw new Error("当前打包环境未内置 tsx，暂不支持启动 TypeScript 版 DSH 插件子进程");
  }
}

export interface DshRuntimeEntry {
  host: PluginProcessHost;
  entry: string;
  tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
}

/** 每个 DSH 包一个独立子进程；只开放 compat.ts 明确列出的服务。 */
export class DshRuntime {
  private entries = new Map<string, DshRuntimeEntry>();

  public async start(pluginId: string, manifest: DshPackageMetadata & { entry: string; permissions?: never[] }): Promise<DshRuntimeEntry> {
    const compatibility = analyzeDshCompatibility(manifest);
    if (compatibility.status === "incompatible") {
      throw new Error(`DSH_INCOMPATIBLE: ${compatibility.reason}; missing=${compatibility.missingServices.join(",")}`);
    }
    if (compatibility.status === "partial") {
      throw new Error(`DSH_INCOMPATIBLE: ${compatibility.reason}；模型服务尚未接入代理`);
    }
    await this.stop(pluginId);
    const host = new PluginProcessHost({
      pluginId,
      manifest: {
        schemaVersion: 1,
        id: pluginId,
        name: pluginId,
        version: "0.0.0",
        description: "",
        kinds: ["dsh-plugin"],
        provides: ["tools"],
        runtime: "dsh-child",
        entry: manifest.entry,
        inject: manifest.inject ?? [],
        depends: [],
        apiVersion: "1.0.0",
        permissions: [],
        platforms: [],
        inferred: false,
        metadata: {}
      },
      entry: childEntry,
      nodeArgs: ["--import", resolveTsxImport()],
      // tsx/esbuild 需要派生自身进程，无法在 Node permission 模型下同时禁止 child-process。
      // 因此开发模式只保证独立进程与能力代理，不宣称 OS 文件隔离；生产必须改用编译后 JS
      // 并传入仅含 Daemon SDK + 插件目录的 --allow-fs-read，且不开放 child-process。
      nodePermissionArgs: [],
      adapter: {
        onCapability: async (request) => {
          throw new Error(`UNAUTHORIZED: DSH 子集未开放 Daemon 能力 ${request.method}`);
        }
      }
    });
    await host.start();
    try {
      await host.call("dsh.apply", { entry: manifest.entry }, 15_000);
      const tools = await host.call("dsh.tool.list") as DshRuntimeEntry["tools"];
      const entry = { host, entry: manifest.entry, tools };
      this.entries.set(pluginId, entry);
      return entry;
    } catch (error) {
      await host.stop();
      throw error;
    }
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
