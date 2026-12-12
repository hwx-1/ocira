import { randomUUID } from "node:crypto";
import {
  CORE_EXTENSION_POINTS,
  PluginKernelError,
  type ExtensionPointDefinition,
  type KernelLogger,
  type RegisteredExtension
} from "./types.js";
import {
  HarnessService,
  isHarnessServiceConstructor,
  normalizeInject,
  type HarnessPlugin,
  type InjectSpec,
  type NormalizedInject,
  type ScopeSnapshot,
  type ScopeStatus
} from "./service.js";

const noopLogger: KernelLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

interface ListenerEntry {
  fn: (...args: unknown[]) => unknown;
  scope: ForkScope;
  prepend: boolean;
}

interface ServiceSlot {
  name: string;
  version: string;
  implementation: unknown;
  ownerScope: ForkScope;
  registry: Map<string, ServiceSlot>;
}

export interface HarnessOptions {
  logger?: KernelLogger;
  apiVersion?: string;
  now?: () => number;
}

export interface OnOptions {
  prepend?: boolean;
}

/**
 * Cordis / DeepSeek Harness 风格上下文接口。
 * 支持通过属性直接访问已提供服务（如 `ctx.tools`、`ctx.models`），
 * 也支持显式 `ctx.get(name)` / `ctx.requireService(name)`。
 */
export interface HarnessContext {
  readonly root: Harness;
  readonly scope: ForkScope;
  readonly apiVersion: string;
  readonly log: KernelLogger;

  plugin<C = unknown>(plugin: HarnessPlugin<C>, config?: C): ForkScope<C>;
  inject(deps: InjectSpec, callback: (ctx: HarnessContext) => void | Promise<void>): ForkScope<void>;
  fork(config?: Record<string, unknown>): ForkScope<Record<string, unknown>>;
  extend(props: Record<string, unknown>): HarnessContext;
  isolate(serviceNames: readonly string[]): HarnessContext;

  provide<T = unknown>(name: string, implementation: T, version?: string): () => void;
  get<T = unknown>(name: string): T | undefined;
  tryService<T = unknown>(name: string): T | undefined;
  requireService<T = unknown>(name: string): T;
  hasService(name: string): boolean;

  defineExtensionPoint<T = unknown>(definition: ExtensionPointDefinition<T>): void;
  registerExtension<T = unknown>(point: string, implementation: T): () => void;
  setDefaultExtension<T = unknown>(point: string, implementation: T): () => void;
  getExtensions<T = unknown>(point: string): RegisteredExtension<T>[];
  getDefault<T = unknown>(point: string): T | undefined;

  on(event: string, listener: (...args: any[]) => unknown, options?: OnOptions): () => void;
  once(event: string, listener: (...args: any[]) => unknown): () => void;
  emit(event: string, ...args: unknown[]): void;
  parallel(event: string, ...args: unknown[]): Promise<unknown[]>;
  serial(event: string, ...args: unknown[]): Promise<unknown[]>;
  bail<T = unknown>(event: string, ...args: unknown[]): Promise<T | undefined>;
  bailSync<T = unknown>(event: string, ...args: unknown[]): T | undefined;
  waterfall<T>(event: string, initialValue: T, ...args: unknown[]): Promise<T>;

  effect(disposer: () => void | Promise<void>): () => void;

  /** 允许以 `ctx.<serviceName>` 方式访问任意已提供服务或 `ctx.extend` 注入属性。 */
  [key: string]: unknown;
}

interface InternalContextState {
  root: Harness;
  scope: ForkScope;
  parent?: InternalContextState;
  extraProps: Record<string, unknown>;
  isolatedKeys: Set<string>;
  localServices: Map<string, ServiceSlot>;
}

const CONTEXT_RESERVED_KEYS = new Set<string | symbol>([
  "root",
  "scope",
  "apiVersion",
  "log",
  "plugin",
  "inject",
  "fork",
  "extend",
  "isolate",
  "provide",
  "get",
  "tryService",
  "requireService",
  "hasService",
  "defineExtensionPoint",
  "registerExtension",
  "setDefaultExtension",
  "getExtensions",
  "getDefault",
  "on",
  "once",
  "emit",
  "parallel",
  "serial",
  "bail",
  "bailSync",
  "waterfall",
  "effect",
  "then",
  "catch",
  "finally",
  "toJSON"
]);

function resolveServiceRegistry(state: InternalContextState, serviceName: string): Map<string, ServiceSlot> {
  let current: InternalContextState | undefined = state;
  while (current) {
    if (current.isolatedKeys.has(serviceName)) {
      return current.localServices;
    }
    current = current.parent;
  }
  return state.root._rootServices;
}

function lookupServiceSlot(state: InternalContextState, serviceName: string): ServiceSlot | undefined {
  let current: InternalContextState | undefined = state;
  while (current) {
    if (current.isolatedKeys.has(serviceName)) {
      return current.localServices.get(serviceName);
    }
    if (current.localServices.has(serviceName)) {
      return current.localServices.get(serviceName);
    }
    current = current.parent;
  }
  return state.root._rootServices.get(serviceName);
}

function lookupExtraProp(state: InternalContextState, prop: string): { found: boolean; value: unknown } {
  let current: InternalContextState | undefined = state;
  while (current) {
    if (Object.prototype.hasOwnProperty.call(current.extraProps, prop)) {
      return { found: true, value: current.extraProps[prop] };
    }
    current = current.parent;
  }
  return { found: false, value: undefined };
}

function resolvePluginMeta<C>(plugin: HarnessPlugin<C>): {
  name: string;
  inject: NormalizedInject;
  reusable: boolean;
  run: (ctx: HarnessContext, config: C) => void | Promise<void>;
} {
  if (isHarnessServiceConstructor(plugin)) {
    return {
      name: plugin.name || "anonymous-service",
      inject: normalizeInject(plugin.inject),
      reusable: Boolean(plugin.reusable),
      run: async (ctx, config) => {
        const instance = new plugin(ctx, config);
        await instance.start();
      }
    };
  }
  if (typeof plugin === "function") {
    const fn = plugin as (ctx: HarnessContext, config: C) => void | Promise<void>;
    return {
      name: plugin.name || "anonymous-plugin",
      inject: normalizeInject(plugin.inject),
      reusable: Boolean(plugin.reusable),
      run: (ctx, config) => fn(ctx, config)
    };
  }
  return {
    name: plugin.name || "anonymous-plugin",
    inject: normalizeInject(plugin.inject),
    reusable: Boolean(plugin.reusable),
    run: (ctx, config) => plugin.apply(ctx, config)
  };
}

/**
 * 单个插件挂载实例的作用域（Fiber）。
 * 追踪该插件注册的所有服务、扩展、监听器、副作用与子插件作用域；
 * 支持响应式依赖等待（pending → active → pending → active）与配置热更新。
 */
export class ForkScope<C = any> {
  public readonly id: string;
  public readonly name: string;
  public readonly inject: NormalizedInject;
  public readonly parent?: ForkScope;
  public readonly root: Harness;
  public readonly children = new Set<ForkScope>();
  public config: C;
  public status: ScopeStatus = "pending";
  public startedAt?: number;
  public lastError?: string;

  /** @internal */
  readonly _contextState: InternalContextState;
  /** @internal */
  readonly _ctx: HarnessContext;
  /** @internal */
  readonly _providedServices = new Set<string>();
  /** @internal */
  readonly _disposers: Array<() => void | Promise<void>> = [];
  /** @internal */
  readonly _listeners: Array<() => void> = [];

  private readonly plugin: HarnessPlugin<C>;
  private readonly runFn: (ctx: HarnessContext, config: C) => void | Promise<void>;
  private permanentlyDisposed = false;
  private activeTransition: Promise<void> = Promise.resolve();
  private activeWaiters: Array<() => void> = [];

  constructor(
    root: Harness,
    parentState: InternalContextState | undefined,
    parentScope: ForkScope | undefined,
    plugin: HarnessPlugin<C>,
    config: C,
    overrideName?: string
  ) {
    const meta = resolvePluginMeta(plugin);
    this.id = `${meta.name}#${randomUUID().slice(0, 8)}`;
    this.name = overrideName ?? meta.name;
    this.inject = meta.inject;
    this.plugin = plugin;
    this.runFn = meta.run;
    this.config = config;
    this.root = root;
    this.parent = parentScope;

    this._contextState = {
      root,
      scope: this,
      parent: parentState,
      extraProps: {},
      isolatedKeys: new Set(),
      localServices: new Map()
    };
    this._ctx = createContextProxy(this._contextState);

    if (parentScope) {
      parentScope.children.add(this);
    }
    root._registerScope(this);
  }

  public get ready(): Promise<void> {
    return this.activeTransition;
  }

  public get isDisposed(): boolean {
    return this.permanentlyDisposed;
  }

  /** 若当前已激活则立即返回；否则等待下一次进入 active 状态（若永久销毁则 reject）。 */
  public waitUntilActive(): Promise<void> {
    if (this.status === "active") return Promise.resolve();
    if (this.permanentlyDisposed) {
      return Promise.reject(new Error(`作用域已销毁: ${this.name}`));
    }
    return new Promise((resolve) => {
      this.activeWaiters.push(resolve);
    });
  }

  /** 检查所有必需 inject 服务是否就绪。 */
  public dependenciesSatisfied(): boolean {
    for (const dep of this.inject.required) {
      if (!lookupServiceSlot(this._contextState, dep)) return false;
    }
    return true;
  }

  /** 触发一次状态评估：依赖满足则启动，依赖缺失则回退至 pending。 */
  public _scheduleEvaluate(): Promise<void> {
    if (this.permanentlyDisposed) return this.activeTransition;
    const task = this.activeTransition.then(async () => {
      if (this.permanentlyDisposed) return;
      const satisfied = this.dependenciesSatisfied();
      if (satisfied && (this.status === "pending" || this.status === "error")) {
        await this._activate();
      } else if (!satisfied && (this.status === "active" || this.status === "starting")) {
        await this._deactivate(false);
      }
    });
    this.activeTransition = task.catch(() => undefined);
    this.root._trackPending(this.activeTransition);
    return this.activeTransition;
  }

  /** 热更新插件配置：先清理当前副作用与子作用域，再以新配置重新激活。 */
  public async update(newConfig: C): Promise<void> {
    if (this.permanentlyDisposed) {
      throw new Error(`无法更新已销毁的作用域: ${this.name}`);
    }
    this.config = newConfig;
    const task = this.activeTransition.then(async () => {
      if (this.permanentlyDisposed) return;
      if (this.status === "active" || this.status === "error") {
        await this._deactivate(false);
      }
      if (this.dependenciesSatisfied()) {
        await this._activate();
      }
    });
    this.activeTransition = task.catch(() => undefined);
    this.root._trackPending(this.activeTransition);
    await this.activeTransition;
  }

  /** 永久销毁当前作用域及其全部子作用域、服务、扩展、监听器与副作用。 */
  public async dispose(): Promise<void> {
    if (this.permanentlyDisposed) return this.activeTransition;
    this.permanentlyDisposed = true;
    const task = this.activeTransition.then(async () => {
      await this._deactivate(true);
      this.parent?.children.delete(this);
      this.root._unregisterScope(this);
      this.status = "disposed";
    });
    this.activeTransition = task.catch(() => undefined);
    this.root._trackPending(this.activeTransition);
    await this.activeTransition;
  }

  public snapshot(): ScopeSnapshot {
    return {
      id: this.id,
      name: this.name,
      status: this.status,
      inject: { required: [...this.inject.required], optional: [...this.inject.optional] },
      provides: [...this._providedServices].sort(),
      children: [...this.children].map((child) => child.snapshot()),
      startedAt: this.startedAt,
      lastError: this.lastError
    };
  }

  private async _activate(): Promise<void> {
    this.status = "starting";
    this.lastError = undefined;
    try {
      await this.runFn(this._ctx, this.config);
      if (this.permanentlyDisposed) {
        await this._deactivate(true);
        return;
      }
      this.status = "active";
      this.startedAt = this.root._now();
      for (const resolve of this.activeWaiters.splice(0)) resolve();
      this.root.ctx.emit("harness/scope-active", { id: this.id, name: this.name });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = message;
      this.status = "error";
      this.root._logger.error(`[Harness] 插件 ${this.name} 激活失败: ${message}`);
      await this._cleanupRuntimeState();
      this.root.ctx.emit("harness/scope-error", { id: this.id, name: this.name, error: message });
    }
  }

  private async _deactivate(permanent: boolean): Promise<void> {
    this.status = "disposing";
    await this._cleanupRuntimeState();
    if (!permanent && !this.permanentlyDisposed) {
      this.status = "pending";
      this.root.ctx.emit("harness/scope-pending", { id: this.id, name: this.name });
    } else {
      this.status = "disposed";
      this.root.ctx.emit("harness/scope-disposed", { id: this.id, name: this.name });
    }
  }

  private async _cleanupRuntimeState(): Promise<void> {
    const errors: string[] = [];

    // 1. 先按 LIFO 顺序销毁子作用域
    const childList = [...this.children].reverse();
    for (const child of childList) {
      try {
        await child.dispose();
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    this.children.clear();

    // 2. 移除事件监听器
    for (const unsub of this._listeners.splice(0).reverse()) {
      try {
        unsub();
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }

    // 3. 记录即将下线的服务，执行 disposer（包含服务注销、扩展注销和用户 effect）
    const removedServices = [...this._providedServices];
    for (const disposer of this._disposers.splice(0).reverse()) {
      try {
        await disposer();
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    this._providedServices.clear();

    // 4. 清理隔离注册表中的残留服务
    for (const [name, slot] of [...this._contextState.localServices.entries()]) {
      if (slot.ownerScope === this) {
        this._contextState.localServices.delete(name);
      }
    }
    for (const [name, slot] of [...this.root._rootServices.entries()]) {
      if (slot.ownerScope === this) {
        this.root._rootServices.delete(name);
      }
    }

    if (errors.length) {
      this.lastError = `资源清理部分失败: ${errors.join("; ")}`;
      this.root._logger.warn(`[Harness] ${this.name}: ${this.lastError}`);
    }

    // 5. 通知依赖已移除服务的作用域级联回退为 pending
    if (removedServices.length > 0) {
      this.root._onServicesRemoved(removedServices, this);
    }
  }
}

function createContextProxy(state: InternalContextState): HarnessContext {
  const { root, scope } = state;

  const base: Record<string | symbol, unknown> = {
    root,
    scope,
    apiVersion: root.apiVersion,
    log: {
      info: (message: string, metadata?: Record<string, unknown>) =>
        root._logger.info(`[${scope.name}] ${message}`, metadata),
      warn: (message: string, metadata?: Record<string, unknown>) =>
        root._logger.warn(`[${scope.name}] ${message}`, metadata),
      error: (message: string, metadata?: Record<string, unknown>) =>
        root._logger.error(`[${scope.name}] ${message}`, metadata)
    } satisfies KernelLogger,

    plugin<C = unknown>(plugin: HarnessPlugin<C>, config?: C): ForkScope<C> {
      const child = new ForkScope(root, state, scope, plugin, config as C);
      void child._scheduleEvaluate();
      return child;
    },

    inject(deps: InjectSpec, callback: (ctx: HarnessContext) => void | Promise<void>): ForkScope<void> {
      const child = new ForkScope<void>(
        root,
        state,
        scope,
        {
          name: `${scope.name}:inject`,
          inject: deps,
          apply: (childCtx) => callback(childCtx)
        },
        undefined
      );
      void child._scheduleEvaluate();
      return child;
    },

    fork(config: Record<string, unknown> = {}): ForkScope<Record<string, unknown>> {
      const child = new ForkScope<Record<string, unknown>>(
        root,
        state,
        scope,
        {
          name: `${scope.name}:fork`,
          apply: () => undefined
        },
        config
      );
      void child._scheduleEvaluate();
      return child;
    },

    extend(props: Record<string, unknown>): HarnessContext {
      const nextState: InternalContextState = {
        root,
        scope,
        parent: state,
        extraProps: { ...props },
        isolatedKeys: new Set(),
        localServices: new Map()
      };
      return createContextProxy(nextState);
    },

    isolate(serviceNames: readonly string[]): HarnessContext {
      const nextState: InternalContextState = {
        root,
        scope,
        parent: state,
        extraProps: {},
        isolatedKeys: new Set(serviceNames),
        localServices: new Map()
      };
      return createContextProxy(nextState);
    },

    provide<T = unknown>(name: string, implementation: T, version = "1.0.0"): () => void {
      const registry = resolveServiceRegistry(state, name);
      const existing = registry.get(name);
      if (existing && existing.ownerScope !== scope && !existing.ownerScope.isDisposed) {
        throw new Error(`服务 ${name} 已由 ${existing.ownerScope.name} 提供`);
      }
      const slot: ServiceSlot = {
        name,
        version,
        implementation,
        ownerScope: scope,
        registry
      };
      registry.set(name, slot);
      scope._providedServices.add(name);

      const disposeService = () => {
        if (registry.get(name) === slot) {
          registry.delete(name);
          scope._providedServices.delete(name);
          root._onServicesRemoved([name], scope);
        }
      };
      scope._disposers.push(disposeService);
      root._onServiceProvided(name);
      return disposeService;
    },

    get<T = unknown>(name: string): T | undefined {
      return lookupServiceSlot(state, name)?.implementation as T | undefined;
    },

    tryService<T = unknown>(name: string): T | undefined {
      return lookupServiceSlot(state, name)?.implementation as T | undefined;
    },

    requireService<T = unknown>(name: string): T {
      const slot = lookupServiceSlot(state, name);
      if (!slot) {
        throw new PluginKernelError("DEPENDENCY_MISSING", `服务不可用: ${name}`, scope.name);
      }
      return slot.implementation as T;
    },

    hasService(name: string): boolean {
      return Boolean(lookupServiceSlot(state, name));
    },

    defineExtensionPoint<T = unknown>(definition: ExtensionPointDefinition<T>): void {
      root.defineExtensionPoint(definition);
    },

    registerExtension<T = unknown>(point: string, implementation: T): () => void {
      return root._registerExtension(scope, point, implementation);
    },

    setDefaultExtension<T = unknown>(point: string, implementation: T): () => void {
      return root._setDefaultExtension(scope, point, implementation);
    },

    getExtensions<T = unknown>(point: string): RegisteredExtension<T>[] {
      return root.getExtensions<T>(point);
    },

    getDefault<T = unknown>(point: string): T | undefined {
      return root.getDefault<T>(point);
    },

    on(event: string, listener: (...args: any[]) => unknown, options?: OnOptions): () => void {
      return root._addListener(scope, event, listener, Boolean(options?.prepend));
    },

    once(event: string, listener: (...args: any[]) => unknown): () => void {
      let unsub: (() => void) | undefined;
      const wrapped = (...args: unknown[]) => {
        unsub?.();
        return listener(...args);
      };
      unsub = root._addListener(scope, event, wrapped, false);
      return unsub;
    },

    emit(event: string, ...args: unknown[]): void {
      root._emit(event, args);
    },

    parallel(event: string, ...args: unknown[]): Promise<unknown[]> {
      return root._parallel(event, args);
    },

    serial(event: string, ...args: unknown[]): Promise<unknown[]> {
      return root._serial(event, args);
    },

    bail<T = unknown>(event: string, ...args: unknown[]): Promise<T | undefined> {
      return root._bail<T>(event, args);
    },

    bailSync<T = unknown>(event: string, ...args: unknown[]): T | undefined {
      return root._bailSync<T>(event, args);
    },

    waterfall<T>(event: string, initialValue: T, ...args: unknown[]): Promise<T> {
      return root._waterfall<T>(event, initialValue, args);
    },

    effect(disposer: () => void | Promise<void>): () => void {
      scope._disposers.push(disposer);
      return () => {
        const index = scope._disposers.indexOf(disposer);
        if (index >= 0) scope._disposers.splice(index, 1);
      };
    }
  };

  return new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol" || prop === "then" || prop === "catch" || prop === "finally") {
        return Reflect.get(target, prop, receiver);
      }
      const extra = lookupExtraProp(state, prop);
      if (extra.found) return extra.value;
      if (CONTEXT_RESERVED_KEYS.has(prop) || prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      const slot = lookupServiceSlot(state, prop);
      if (slot) return slot.implementation;
      return undefined;
    },
    has(target, prop) {
      if (typeof prop === "symbol" || prop in target) return true;
      if (lookupExtraProp(state, prop).found) return true;
      return Boolean(lookupServiceSlot(state, prop));
    }
  }) as unknown as HarnessContext;
}

/**
 * DeepSeek Harness 根容器：实现“万物皆可插件”的响应式上下文树。
 * 所有核心能力（存储、模型、工具、Skill、沙箱、审批、循环、DAG、调度、传输、UI）
 * 以及外部插件均可作为插件挂载在同一 Harness 上下文树中，支持热替换与级联清理。
 */
export class Harness {
  public readonly apiVersion: string;
  public readonly rootScope: ForkScope<void>;
  public readonly ctx: HarnessContext;

  /** @internal */
  readonly _logger: KernelLogger;
  /** @internal */
  readonly _now: () => number;
  /** @internal */
  readonly _rootServices = new Map<string, ServiceSlot>();

  private readonly scopes = new Set<ForkScope>();
  private readonly listeners = new Map<string, ListenerEntry[]>();
  private readonly points = new Map<string, ExtensionPointDefinition>();
  private readonly extensions = new Map<string, RegisteredExtension[]>();
  private readonly defaults = new Map<string, RegisteredExtension>();
  private readonly pendingTransitions = new Set<Promise<void>>();

  constructor(options: HarnessOptions = {}) {
    this._logger = options.logger ?? noopLogger;
    this.apiVersion = options.apiVersion ?? "1.0.0";
    this._now = options.now ?? Date.now;

    for (const point of CORE_EXTENSION_POINTS) {
      this.defineExtensionPoint({
        name: point,
        version: "1.0.0",
        multiple: point === "tools" || point === "skills"
      });
    }

    this.rootScope = new ForkScope<void>(
      this,
      undefined,
      undefined,
      { name: "harness:root", apply: () => undefined },
      undefined,
      "harness:root"
    );
    this.rootScope.status = "active";
    this.rootScope.startedAt = this._now();
    this.ctx = this.rootScope._ctx;
  }

  public plugin<C = unknown>(plugin: HarnessPlugin<C>, config?: C): ForkScope<C> {
    return this.ctx.plugin(plugin, config);
  }

  public inject(deps: InjectSpec, callback: (ctx: HarnessContext) => void | Promise<void>): ForkScope<void> {
    return this.ctx.inject(deps, callback);
  }

  public provide<T = unknown>(name: string, implementation: T, version = "1.0.0"): () => void {
    return this.ctx.provide(name, implementation, version);
  }

  public getService<T = unknown>(name: string): T | undefined {
    return this.ctx.get<T>(name);
  }

  public defineExtensionPoint<T = unknown>(definition: ExtensionPointDefinition<T>): void {
    if (this.points.has(definition.name)) throw new Error(`扩展点已定义: ${definition.name}`);
    this.points.set(definition.name, definition as ExtensionPointDefinition);
    if (!this.extensions.has(definition.name)) this.extensions.set(definition.name, []);
  }

  public getExtensions<T = unknown>(point: string): RegisteredExtension<T>[] {
    return [...(this.extensions.get(point) ?? [])] as RegisteredExtension<T>[];
  }

  public getDefault<T = unknown>(point: string): T | undefined {
    return this.defaults.get(point)?.implementation as T | undefined;
  }

  /** 按名称或 ID 查找顶层/子树中的插件作用域。 */
  public findScope(nameOrId: string): ForkScope | undefined {
    for (const scope of this.scopes) {
      if (scope !== this.rootScope && (scope.id === nameOrId || scope.name === nameOrId)) {
        return scope;
      }
    }
    return undefined;
  }

  /** 热替换已挂载插件：先卸载旧实现（依赖方自动回退 pending），再挂载新实现并自动重新激活依赖方。 */
  public async replace<C = unknown>(nameOrId: string, replacement: HarnessPlugin<C>, config?: C): Promise<ForkScope<C>> {
    const existing = this.findScope(nameOrId);
    if (existing) {
      await existing.dispose();
    }
    const mounted = this.plugin(replacement, config);
    await this.flush();
    return mounted;
  }

  /** 等待所有进行中的异步激活、依赖级联与销毁操作收敛。 */
  public async flush(): Promise<void> {
    while (this.pendingTransitions.size > 0) {
      const batch = [...this.pendingTransitions];
      await Promise.all(batch);
    }
  }

  public listScopes(): ScopeSnapshot[] {
    return [...this.rootScope.children].map((child) => child.snapshot());
  }

  public inspect(): {
    root: ScopeSnapshot;
    services: string[];
    activeCount: number;
    pendingCount: number;
    errorCount: number;
  } {
    let activeCount = 0;
    let pendingCount = 0;
    let errorCount = 0;
    for (const scope of this.scopes) {
      if (scope === this.rootScope) continue;
      if (scope.status === "active") activeCount += 1;
      else if (scope.status === "pending") pendingCount += 1;
      else if (scope.status === "error") errorCount += 1;
    }
    return {
      root: this.rootScope.snapshot(),
      services: [...this._rootServices.keys()].sort(),
      activeCount,
      pendingCount,
      errorCount
    };
  }

  public async dispose(): Promise<void> {
    await this.rootScope.dispose();
    await this.flush();
  }

  public async shutdown(): Promise<void> {
    await this.dispose();
  }

  /** @internal */
  _registerScope(scope: ForkScope): void {
    this.scopes.add(scope);
  }

  /** @internal */
  _unregisterScope(scope: ForkScope): void {
    this.scopes.delete(scope);
  }

  /** @internal */
  _trackPending(promise: Promise<void>): void {
    this.pendingTransitions.add(promise);
    void promise.finally(() => {
      this.pendingTransitions.delete(promise);
    });
  }

  /** @internal */
  _onServiceProvided(serviceName: string): void {
    this._emit("harness/service-provided", [serviceName]);
    for (const scope of [...this.scopes]) {
      if (scope === this.rootScope || scope.isDisposed) continue;
      if (scope.status === "pending" && scope.inject.required.includes(serviceName)) {
        void scope._scheduleEvaluate();
      }
    }
  }

  /** @internal */
  _onServicesRemoved(serviceNames: string[], originScope: ForkScope): void {
    const removedSet = new Set(serviceNames);
    this._emit("harness/service-removed", [serviceNames]);
    for (const scope of [...this.scopes]) {
      if (scope === this.rootScope || scope === originScope || scope.isDisposed) continue;
      if (
        (scope.status === "active" || scope.status === "starting") &&
        scope.inject.required.some((dep) => removedSet.has(dep))
      ) {
        void scope._scheduleEvaluate();
      }
    }
  }

  /** @internal */
  _registerExtension<T>(scope: ForkScope, point: string, implementation: T): () => void {
    const definition = this.points.get(point);
    if (!definition) throw new Error(`未知扩展点: ${point}`);
    const validation = definition.validate?.(implementation);
    if (validation === false || typeof validation === "string") {
      throw new Error(`扩展 ${scope.name}/${point} 校验失败: ${validation || "invalid"}`);
    }
    const list = this.extensions.get(point)!;
    if (!definition.multiple && list.some((x) => x.pluginId !== scope.name)) {
      throw new Error(`扩展点 ${point} 不允许同时注册多个实现；请使用 setDefaultExtension 替换默认实现`);
    }
    const registration: RegisteredExtension = {
      pluginId: scope.name,
      point,
      version: this.apiVersion,
      implementation,
      registeredAt: this._now()
    };
    list.push(registration);
    const disposer = () => {
      const current = this.extensions.get(point);
      const index = current?.indexOf(registration) ?? -1;
      if (index >= 0) current!.splice(index, 1);
    };
    scope._disposers.push(disposer);
    return disposer;
  }

  /** @internal */
  _setDefaultExtension<T>(scope: ForkScope, point: string, implementation: T): () => void {
    if (!this.points.has(point)) throw new Error(`未知扩展点: ${point}`);
    const registration: RegisteredExtension = {
      pluginId: scope.name,
      point,
      version: this.apiVersion,
      implementation,
      registeredAt: this._now()
    };
    const previous = this.defaults.get(point);
    this.defaults.set(point, registration);
    const disposer = () => {
      if (this.defaults.get(point) === registration) {
        if (previous) this.defaults.set(point, previous);
        else this.defaults.delete(point);
      }
    };
    scope._disposers.push(disposer);
    return disposer;
  }

  /** @internal */
  _addListener(
    scope: ForkScope,
    event: string,
    fn: (...args: unknown[]) => unknown,
    prepend: boolean
  ): () => void {
    const list = this.listeners.get(event) ?? [];
    const entry: ListenerEntry = { fn, scope, prepend };
    if (prepend) list.unshift(entry);
    else list.push(entry);
    this.listeners.set(event, list);

    const unsubscribe = () => {
      const current = this.listeners.get(event);
      if (!current) return;
      const index = current.indexOf(entry);
      if (index >= 0) current.splice(index, 1);
      if (current.length === 0) this.listeners.delete(event);
    };
    scope._listeners.push(unsubscribe);
    return unsubscribe;
  }

  /** @internal */
  _emit(event: string, args: unknown[]): void {
    for (const entry of [...(this.listeners.get(event) ?? [])]) {
      try {
        entry.fn(...args);
      } catch (error) {
        this._logger.warn(`[Harness] 事件处理器失败 (${event} / ${entry.scope.name}): ${String(error)}`);
      }
    }
  }

  /** @internal */
  async _parallel(event: string, args: unknown[]): Promise<unknown[]> {
    const entries = [...(this.listeners.get(event) ?? [])];
    return Promise.all(
      entries.map(async (entry) => {
        try {
          return await entry.fn(...args);
        } catch (error) {
          this._logger.warn(`[Harness] parallel 事件失败 (${event} / ${entry.scope.name}): ${String(error)}`);
          return undefined;
        }
      })
    );
  }

  /** @internal */
  async _serial(event: string, args: unknown[]): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const entry of [...(this.listeners.get(event) ?? [])]) {
      results.push(await entry.fn(...args));
    }
    return results;
  }

  /** @internal */
  async _bail<T>(event: string, args: unknown[]): Promise<T | undefined> {
    for (const entry of [...(this.listeners.get(event) ?? [])]) {
      const result = await entry.fn(...args);
      if (result !== undefined) return result as T;
    }
    return undefined;
  }

  /** @internal */
  _bailSync<T>(event: string, args: unknown[]): T | undefined {
    for (const entry of [...(this.listeners.get(event) ?? [])]) {
      const result = entry.fn(...args);
      if (result !== undefined) return result as T;
    }
    return undefined;
  }

  /** @internal */
  async _waterfall<T>(event: string, initialValue: T, args: unknown[]): Promise<T> {
    let current = initialValue;
    for (const entry of [...(this.listeners.get(event) ?? [])]) {
      const next = await entry.fn(current, ...args);
      if (next !== undefined) current = next as T;
    }
    return current;
  }
}

export { HarnessService };
export type {
  HarnessPlugin,
  InjectSpec,
  NormalizedInject,
  ScopeSnapshot,
  ScopeStatus
};
