import type { HarnessContext } from "./harness.js";

/**
 * Cordis / DeepSeek Harness 风格依赖声明：
 * - `string[]`: 全部为必需服务
 * - `{ required?: string[]; optional?: string[] }`: 区分必需与可选服务
 */
export type InjectSpec =
  | readonly string[]
  | {
      required?: readonly string[];
      optional?: readonly string[];
    };

export interface NormalizedInject {
  required: string[];
  optional: string[];
}

export function normalizeInject(spec?: InjectSpec): NormalizedInject {
  if (!spec) return { required: [], optional: [] };
  if (Array.isArray(spec)) {
    return { required: [...new Set(spec.map(String).filter(Boolean))], optional: [] };
  }
  const obj = spec as { required?: readonly string[]; optional?: readonly string[] };
  const required = [...new Set((obj.required ?? []).map(String).filter(Boolean))];
  const optional = [...new Set((obj.optional ?? []).map(String).filter((s) => Boolean(s) && !required.includes(s)))];
  return { required, optional };
}

export type ScopeStatus = "pending" | "starting" | "active" | "disposing" | "disposed" | "error";

export interface ScopeSnapshot {
  id: string;
  name: string;
  status: ScopeStatus;
  inject: NormalizedInject;
  provides: string[];
  children: ScopeSnapshot[];
  startedAt?: number;
  lastError?: string;
}

export type HarnessPluginFunction<C = unknown> = {
  (ctx: HarnessContext, config: C): void | Promise<void>;
  name?: string;
  inject?: InjectSpec;
  reusable?: boolean;
};

export interface HarnessPluginObject<C = unknown> {
  name?: string;
  inject?: InjectSpec;
  reusable?: boolean;
  apply: (ctx: HarnessContext, config: C) => void | Promise<void>;
}

export interface HarnessServiceConstructor<C = unknown, T extends HarnessService<C> = HarnessService<C>> {
  new (ctx: HarnessContext, config: C): T;
  name: string;
  inject?: InjectSpec;
  reusable?: boolean;
  prototype: T;
}

export type HarnessPlugin<C = unknown> =
  | HarnessPluginFunction<C>
  | HarnessPluginObject<C>
  | HarnessServiceConstructor<C>;

/**
 * Cordis / DeepSeek Harness 风格服务基类。
 * 继承此类并在构造中调用 `super(ctx, "serviceName", true)` 即可自动将自身注册为上下文服务，
 * 并在作用域销毁时自动调用 `stop()` 清理资源。
 */
export abstract class HarnessService<C = unknown> {
  static readonly __isHarnessService = true;
  static inject?: InjectSpec;
  static reusable?: boolean;

  public readonly ctx: HarnessContext;
  public readonly serviceName: string;
  public readonly config: C;

  constructor(ctx: HarnessContext, name: string, immediate = true, config?: C) {
    this.ctx = ctx;
    this.serviceName = name;
    this.config = config as C;
    ctx.effect(() => this.stop());
    if (immediate) {
      ctx.provide(name, this);
    }
  }

  /** 服务激活时由 Harness 调用；子类可覆写以执行异步初始化。 */
  public start(): void | Promise<void> {
    return undefined;
  }

  /** 作用域销毁时由 Harness 自动调用；子类可覆写以释放连接/句柄/定时器。 */
  public stop(): void | Promise<void> {
    return undefined;
  }
}

export function isHarnessServiceConstructor(plugin: unknown): plugin is HarnessServiceConstructor {
  if (typeof plugin !== "function") return false;
  const proto = plugin.prototype;
  return Boolean(
    (plugin as { __isHarnessService?: boolean }).__isHarnessService ||
    (proto && proto instanceof HarnessService)
  );
}
