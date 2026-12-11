import { randomUUID } from "node:crypto";
import type { PluginDiagnostic } from "@myagent/protocol-sdk/plugin-kernel";
import {
  CORE_EXTENSION_POINTS,
  PluginKernelError,
  type AuditSink,
  type ExtensionPointDefinition,
  type KernelLogger,
  type KernelPluginSnapshot,
  type KernelPluginStatus,
  type PluginContext,
  type PluginDefinition,
  type PluginEventMap,
  type RegisteredExtension
} from "./types.js";
import { isApiCompatible, satisfiesVersion } from "./semver.js";

interface ServiceRegistration {
  pluginId: string;
  version: string;
  implementation: unknown;
}

interface PluginRecord {
  definition: PluginDefinition;
  status: KernelPluginStatus;
  disposers: Array<() => void | Promise<void>>;
  eventUnsubscribers: Array<() => void>;
  diagnostics: PluginDiagnostic[];
  startedAt?: number;
  lastError?: string;
}

type EventHandler = (payload: unknown) => void;

const noopLogger: KernelLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

export interface PluginKernelOptions {
  logger?: KernelLogger;
  audit?: AuditSink;
  apiVersion?: string;
  /** 测试可注入时钟；生产默认 Date.now。 */
  now?: () => number;
}

/**
 * 可信内置插件与外部插件共用的内存内核。
 * 外部进程宿主在 Task 7 实现；这里不假设 apply 拥有 Node/Daemon 全局能力。
 */
export class PluginKernel {
  private plugins = new Map<string, PluginRecord>();
  private services = new Map<string, ServiceRegistration>();
  private points = new Map<string, ExtensionPointDefinition>();
  private extensions = new Map<string, RegisteredExtension[]>();
  private defaults = new Map<string, RegisteredExtension>();
  private globalHandlers = new Map<string, Set<EventHandler>>();
  private starting = new Set<string>();
  private stopping = new Set<string>();
  private readonly logger: KernelLogger;
  private readonly audit?: AuditSink;
  private readonly apiVersion: string;
  private readonly now: () => number;

  constructor(options: PluginKernelOptions = {}) {
    this.logger = options.logger ?? noopLogger;
    this.audit = options.audit;
    this.apiVersion = options.apiVersion ?? "1.0.0";
    this.now = options.now ?? Date.now;
    for (const point of CORE_EXTENSION_POINTS) {
      this.defineExtensionPoint({ name: point, version: "1.0.0", multiple: point === "tools" || point === "skills" });
    }
  }

  public defineExtensionPoint<T>(definition: ExtensionPointDefinition<T>): void {
    if (this.points.has(definition.name)) throw new Error(`扩展点已定义: ${definition.name}`);
    this.points.set(definition.name, definition as ExtensionPointDefinition);
    if (!this.extensions.has(definition.name)) this.extensions.set(definition.name, []);
  }

  public register(plugin: PluginDefinition): void {
    const id = plugin.manifest.id;
    if (this.plugins.has(id)) throw new PluginKernelError("DUPLICATE_PLUGIN", `插件已注册: ${id}`, id);
    if (!isApiCompatible(this.apiVersion, plugin.manifest.apiVersion)) {
      throw new PluginKernelError(
        "API_INCOMPATIBLE",
        `插件要求 API ${plugin.manifest.apiVersion}，当前内核 ${this.apiVersion}`,
        id
      );
    }
    this.plugins.set(id, {
      definition: plugin,
      status: "registered",
      disposers: [],
      eventUnsubscribers: [],
      diagnostics: []
    });
  }

  public unregister(pluginId: string): void {
    if (this.plugins.get(pluginId)?.status === "running") {
      throw new Error(`请先停止插件再注销: ${pluginId}`);
    }
    this.plugins.delete(pluginId);
  }

  /** 按 depends/inject 与 providesServices 做确定性拓扑排序；缺失/循环依赖直接拒绝整批启动。 */
  public resolveStartupOrder(pluginIds?: string[]): string[] {
    const ids = pluginIds ?? [...this.plugins.keys()];
    const selected = new Set(ids);
    const provides = new Map<string, string>();
    for (const id of ids) {
      const plugin = this.plugins.get(id);
      if (!plugin) throw new PluginKernelError("UNAVAILABLE", `插件未注册: ${id}`, id);
      for (const service of plugin.definition.providesServices ?? []) {
        const owner = provides.get(service);
        if (owner && owner !== id) {
          throw new PluginKernelError("DEPENDENCY_CYCLE", `服务 ${service} 同时由 ${owner} 和 ${id} 提供`, id);
        }
        provides.set(service, id);
      }
    }

    const dependencies = new Map<string, Set<string>>();
    for (const id of ids) {
      const plugin = this.plugins.get(id)!;
      const deps = new Set<string>();
      for (const dependency of plugin.definition.manifest.depends) {
        if (!selected.has(dependency.id)) {
          if (dependency.optional) continue;
          throw new PluginKernelError(
            "DEPENDENCY_MISSING",
            `缺少依赖插件 ${dependency.id}（${id}）`,
            id
          );
        }
        deps.add(dependency.id);
      }
      for (const service of plugin.definition.manifest.inject) {
        const provider = provides.get(service) ?? this.services.get(service)?.pluginId;
        if (!provider) throw new PluginKernelError("DEPENDENCY_MISSING", `缺少服务 ${service}（${id}）`, id);
        if (selected.has(provider)) deps.add(provider);
      }
      dependencies.set(id, deps);
    }

    // 插件依赖版本单独校验，避免上面的占位分支误解为自身版本。
    for (const id of ids) {
      const plugin = this.plugins.get(id)!;
      for (const dependency of plugin.definition.manifest.depends) {
        if (!selected.has(dependency.id)) continue;
        const required = dependency.version ?? "*";
        const actual = this.plugins.get(dependency.id)!.definition.manifest.version;
        if (!satisfiesVersion(actual, required)) {
          throw new PluginKernelError(
            "API_INCOMPATIBLE",
            `依赖 ${dependency.id} 版本 ${actual} 不满足 ${required}（${id}）`,
            id
          );
        }
      }
    }

    const ordered: string[] = [];
    const state = new Map<string, 0 | 1 | 2>();
    const visit = (id: string, chain: string[]) => {
      const mark = state.get(id) ?? 0;
      if (mark === 2) return;
      if (mark === 1) {
        throw new PluginKernelError("DEPENDENCY_CYCLE", `插件依赖存在循环: ${[...chain, id].join(" → ")}`, id);
      }
      state.set(id, 1);
      for (const dep of dependencies.get(id) ?? []) visit(dep, [...chain, id]);
      state.set(id, 2);
      ordered.push(id);
    };
    for (const id of [...ids].sort()) visit(id, []);
    return ordered;
  }

  public async startAll(pluginIds?: string[]): Promise<void> {
    const order = this.resolveStartupOrder(pluginIds);
    for (const id of order) await this.start(id);
  }

  public async start(pluginId: string): Promise<void> {
    const record = this.plugins.get(pluginId);
    if (!record) throw new PluginKernelError("UNAVAILABLE", `插件未注册: ${pluginId}`, pluginId);
    if (record.status === "running" || record.status === "starting") return;
    if (this.starting.has(pluginId)) return;

    // 启动前确保必需依赖当前可用；直接 start 单个插件也不能绕过 inject。
    for (const service of record.definition.manifest.inject) {
      if (!this.services.has(service)) {
        throw new PluginKernelError("DEPENDENCY_MISSING", `缺少服务 ${service}（${pluginId}）`, pluginId);
      }
    }

    this.starting.add(pluginId);
    record.status = "starting";
    record.lastError = undefined;
    const context = this.createContext(pluginId, record);
    try {
      await record.definition.apply(context);
      record.status = "running";
      record.startedAt = this.now();
      this.emit("kernel.changed", { pluginId, status: "running" });
      this.logger.info(`[PluginKernel] 已启动 ${pluginId}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      record.status = "error";
      record.lastError = message;
      record.diagnostics.push({
        id: randomUUID(),
        pluginId,
        code: "PLUGIN_APPLY_FAILED",
        severity: "error",
        message,
        at: this.now()
      });
      await this.dispose(record, false);
      this.emit("kernel.changed", { pluginId, status: "error", message });
      this.logger.error(`[PluginKernel] 启动失败 ${pluginId}: ${message}`);
      // 单插件失败不向外抛出到 startAll 循环之外；调用方可通过快照发现。
    } finally {
      this.starting.delete(pluginId);
    }
  }

  public async stop(pluginId: string): Promise<void> {
    const record = this.plugins.get(pluginId);
    if (!record || record.status === "stopped" || record.status === "registered") return;
    if (this.stopping.has(pluginId)) return;
    this.stopping.add(pluginId);
    record.status = "stopping";
    try {
      await this.dispose(record, true);
      this.removeContributions(pluginId);
      record.status = "stopped";
      this.emit("kernel.changed", { pluginId, status: "stopped" });
    } finally {
      this.stopping.delete(pluginId);
    }
  }

  public async restart(pluginId: string): Promise<void> {
    await this.stop(pluginId);
    const record = this.plugins.get(pluginId);
    if (record) {
      record.status = "registered";
      await this.start(pluginId);
    }
  }

  public async shutdown(): Promise<void> {
    const ids = [...this.plugins.keys()].reverse();
    for (const id of ids) await this.stop(id);
  }

  public snapshot(pluginId: string): KernelPluginSnapshot | undefined {
    const record = this.plugins.get(pluginId);
    if (!record) return undefined;
    return {
      id: pluginId,
      manifestId: record.definition.manifest.id,
      status: record.status,
      providesServices: [...(record.definition.providesServices ?? [])],
      lastError: record.lastError,
      runtime: {
        status: record.status === "error" ? "error" : record.status === "running" ? "running" : "disabled",
        startedAt: record.startedAt,
        lastError: record.lastError,
        toolCount: this.extensions.get("tools")?.filter((x) => x.pluginId === pluginId).length ?? 0,
        restartCount: 0
      },
      diagnostics: [...record.diagnostics]
    };
  }

  public listSnapshots(): KernelPluginSnapshot[] {
    return [...this.plugins.keys()].sort().map((id) => this.snapshot(id)!);
  }

  public getExtensions<T = unknown>(point: string): RegisteredExtension<T>[] {
    return [...(this.extensions.get(point) ?? [])] as RegisteredExtension<T>[];
  }

  public getDefault<T = unknown>(point: string): T | undefined {
    return this.defaults.get(point)?.implementation as T | undefined;
  }

  public getService<T = unknown>(name: string): T | undefined {
    return this.services.get(name)?.implementation as T | undefined;
  }

  private createContext(pluginId: string, record: PluginRecord): PluginContext {
    const manifest = record.definition.manifest;
    const localEvents = new Map<string, Set<EventHandler>>();
    const context: PluginContext = {
      pluginId,
      manifest,
      apiVersion: this.apiVersion,
      requireService: <T,>(name: string) => {
        const service = this.services.get(name);
        if (!service) throw new PluginKernelError("DEPENDENCY_MISSING", `服务不可用: ${name}`, pluginId);
        return service.implementation as T;
      },
      tryService: <T,>(name: string) => this.services.get(name)?.implementation as T | undefined,
      provide: (name, implementation, version = "1.0.0") => {
        const existing = this.services.get(name);
        if (existing && existing.pluginId !== pluginId) {
          throw new Error(`服务 ${name} 已由 ${existing.pluginId} 提供`);
        }
        this.services.set(name, { pluginId, version, implementation });
        record.disposers.push(() => {
          if (this.services.get(name)?.pluginId === pluginId) this.services.delete(name);
        });
      },
      registerExtension: (point, implementation) => {
        const definition = this.points.get(point);
        if (!definition) throw new Error(`未知扩展点: ${point}`);
        const validation = definition.validate?.(implementation);
        if (validation === false || typeof validation === "string") {
          throw new Error(`扩展 ${pluginId}/${point} 校验失败: ${validation || "invalid"}`);
        }
        const registration: RegisteredExtension = {
          pluginId,
          point,
          version: manifest.apiVersion,
          implementation,
          registeredAt: this.now()
        };
        const list = this.extensions.get(point)!;
        if (!definition.multiple && list.some((x) => x.pluginId !== pluginId)) {
          throw new Error(`扩展点 ${point} 不允许同时注册多个实现；请使用 setDefaultExtension 替换默认实现`);
        }
        list.push(registration);
        record.disposers.push(() => {
          const current = this.extensions.get(point);
          const index = current?.indexOf(registration) ?? -1;
          if (index >= 0) current!.splice(index, 1);
        });
      },
      setDefaultExtension: (point, implementation) => {
        if (!this.points.has(point)) throw new Error(`未知扩展点: ${point}`);
        const registration: RegisteredExtension = {
          pluginId,
          point,
          version: manifest.apiVersion,
          implementation,
          registeredAt: this.now()
        };
        const previous = this.defaults.get(point);
        this.defaults.set(point, registration);
        record.disposers.push(() => {
          if (this.defaults.get(point) === registration) {
            if (previous) this.defaults.set(point, previous);
            else this.defaults.delete(point);
          }
        });
      },
      on: (event, handler) => {
        const set = localEvents.get(event) ?? new Set<EventHandler>();
        const wrapped = handler as EventHandler;
        set.add(wrapped);
        localEvents.set(event, set);
        const globalSet = this.globalHandlers.get(event) ?? new Set<EventHandler>();
        globalSet.add(wrapped);
        this.globalHandlers.set(event, globalSet);
        const unsubscribe = () => {
          set.delete(wrapped);
          globalSet.delete(wrapped);
        };
        record.eventUnsubscribers.push(unsubscribe);
        return unsubscribe;
      },
      emit: (event, payload) => this.emit(event, payload),
      effect: (disposer) => record.disposers.push(disposer),
      audit: (summary, decision = "recorded", metadata = {}) => {
        void this.audit?.record({ pluginId, action: "enabled", decision, summary, metadata });
      },
      log: {
        info: (message, metadata) => this.logger.info(`[${pluginId}] ${message}`, metadata),
        warn: (message, metadata) => this.logger.warn(`[${pluginId}] ${message}`, metadata),
        error: (message, metadata) => this.logger.error(`[${pluginId}] ${message}`, metadata)
      }
    };
    return context;
  }

  private emit(event: string, payload: unknown): void {
    for (const handler of [...(this.globalHandlers.get(event) ?? [])]) {
      try {
        handler(payload);
      } catch (error) {
        this.logger.warn(`[PluginKernel] 事件处理器失败 (${event}): ${String(error)}`);
      }
    }
  }

  private async dispose(record: PluginRecord, removeContributions: boolean): Promise<void> {
    const errors: string[] = [];
    for (const unsubscribe of record.eventUnsubscribers.splice(0).reverse()) {
      try {
        unsubscribe();
      } catch (error) {
        errors.push(String(error));
      }
    }
    for (const disposer of record.disposers.splice(0).reverse()) {
      try {
        await disposer();
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (removeContributions) this.removeContributions(record.definition.manifest.id);
    if (errors.length) {
      record.lastError = `资源清理部分失败: ${errors.join("; ")}`;
      this.logger.warn(`[PluginKernel] ${record.definition.manifest.id}: ${record.lastError}`);
    }
  }

  private removeContributions(pluginId: string): void {
    for (const [point, list] of this.extensions) {
      this.extensions.set(point, list.filter((x) => x.pluginId !== pluginId));
    }
    for (const [name, service] of this.services) {
      if (service.pluginId === pluginId) this.services.delete(name);
    }
    for (const [point, registration] of this.defaults) {
      if (registration.pluginId === pluginId) this.defaults.delete(point);
    }
  }
}
