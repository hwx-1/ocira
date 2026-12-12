import type {
  PluginCapability,
  PluginDiagnostic,
  PluginIpcErrorCode,
  PluginManifest,
  PluginRuntimeState
} from "@myagent/protocol-sdk/plugin-kernel";

export interface KernelLogger {
  info(message: string, metadata?: Record<string, unknown>): void;
  warn(message: string, metadata?: Record<string, unknown>): void;
  error(message: string, metadata?: Record<string, unknown>): void;
}

export interface AuditSink {
  record(entry: {
    pluginId?: string;
    action: "enabled" | "disabled" | "runtime_error" | "process_started" | "process_exited";
    decision: "allowed" | "denied" | "approved" | "rejected" | "recorded";
    summary: string;
    metadata?: Record<string, unknown>;
  }): void | Promise<void>;
}

export interface ExtensionPointDefinition<T = unknown> {
  name: string;
  /** 扩展点 API 版本；主版本不同视为不兼容。 */
  version: string;
  description?: string;
  /** false = 同一时刻只允许一个默认实现；测试替换时显式 setDefault。 */
  multiple?: boolean;
  validate?: (implementation: T) => boolean | string;
}

export interface RegisteredExtension<T = unknown> {
  pluginId: string;
  point: string;
  version: string;
  implementation: T;
  registeredAt: number;
}

export interface PluginDefinition {
  manifest: PluginManifest;
  /** 该插件会通过 ctx.provide 注册的服务名，用于启动排序与缺失依赖检测。 */
  providesServices?: string[];
  apply: (ctx: PluginContext) => void | Promise<void>;
}

export type KernelPluginStatus = "registered" | "starting" | "running" | "stopping" | "stopped" | "error";

export interface KernelPluginSnapshot {
  id: string;
  manifestId: string;
  status: KernelPluginStatus;
  providesServices: string[];
  runtime: PluginRuntimeState;
  lastError?: string;
  diagnostics: PluginDiagnostic[];
}

export interface PluginEventMap {
  "kernel.changed": { pluginId?: string; status?: KernelPluginStatus; message?: string };
  [event: string]: unknown;
}

export interface PluginContext {
  readonly pluginId: string;
  readonly manifest: PluginManifest;
  readonly apiVersion: string;
  requireService<T = unknown>(name: string): T;
  tryService<T = unknown>(name: string): T | undefined;
  provide<T = unknown>(name: string, implementation: T, version?: string): void;
  registerExtension<T = unknown>(point: string, implementation: T): void;
  setDefaultExtension<T = unknown>(point: string, implementation: T): void;
  on<K extends Extract<keyof PluginEventMap, string>>(event: K, handler: (payload: PluginEventMap[K]) => void): () => void;
  emit<K extends Extract<keyof PluginEventMap, string>>(event: K, payload: PluginEventMap[K]): void;
  effect(disposer: () => void | Promise<void>): void;
  audit(summary: string, decision?: "allowed" | "denied" | "recorded", metadata?: Record<string, unknown>): void;
  log: KernelLogger;
}

export class PluginKernelError extends Error {
  constructor(
    public code: PluginIpcErrorCode | "DEPENDENCY_MISSING" | "DEPENDENCY_CYCLE" | "API_INCOMPATIBLE" | "DUPLICATE_PLUGIN",
    message: string,
    public pluginId?: string
  ) {
    super(message);
    this.name = "PluginKernelError";
  }
}

/** 首期十一类内核扩展点；默认实现注册在 Task 12 接入。 */
export const CORE_EXTENSION_POINTS = [
  "models",
  "tools",
  "skills",
  "sessions",
  "storage",
  "sandbox",
  "approvals",
  "agent-loop",
  "dag",
  "scheduler",
  "transport",
  "ui"
] as const satisfies readonly PluginCapability[];

export type CoreExtensionPoint = (typeof CORE_EXTENSION_POINTS)[number];
