import type { CoreMessage, CoreTool } from "ai";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import type { PluginKernel } from "./kernel.js";

/** 十一类核心能力的版本化接口。默认适配器只包装既有实现，不改变 RPC/DB 语义。 */
export interface ModelProviderExtension {
  listModels(): Promise<Array<{ id: string; name: string; source: string }>>;
  health?(modelId: string): Promise<{ ok: boolean; error?: string }>;
}

export interface ToolProviderExtension {
  listTools(taskId: string, allowed?: string[]): Record<string, CoreTool>;
  /** 完整任务解析：内置白名单 + Skill + 动态工具；影子 parity 测试使用。 */
  resolveTask?(input: {
    taskId: string;
    expert: { id: string; allowedTools?: string[] };
    allSystemTools: Record<string, CoreTool>;
    normalizeModelNames?: boolean;
  }): Record<string, CoreTool>;
  /** 现有文件/Git/终端/队列/电脑操控工厂；影子注册不替换 DAG 的调用方。 */
  createSystemTools?: (
    roots: { primary: string; extra: string[] },
    taskId: string,
    abortSignal?: AbortSignal
  ) => Record<string, CoreTool>;
}

export interface SkillProviderExtension {
  systemPrompt(): string;
  read(pluginId: string, name: string): { content: string; path: string };
}

export interface SessionRecord {
  id: string;
  title?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SessionStoreExtension {
  list(limit?: number): SessionRecord[];
  get(sessionId: string): SessionRecord | undefined;
}

export interface StorageExtension {
  readonly kind: "sqlite" | string;
  listPluginRecords(): PluginRecordView[];
}

export interface SandboxExtension {
  readonly mode: string;
  checkPath?(filePath: string, roots: string[]): Promise<boolean>;
}

export interface ApprovalExtension {
  request(request: {
    taskId: string;
    actionType: string;
    riskLevel: "medium" | "high";
    summary: string;
    payload?: Record<string, unknown>;
  }): Promise<{ approved: boolean; reason?: string }>;
}

export interface AgentLoopExtension {
  run(input: { taskId: string; prompt: string; signal?: AbortSignal }): Promise<unknown>;
}

export interface DagSchedulerExtension {
  executeTask(taskId: string, prompt: string, workspace: string, options?: Record<string, unknown>): Promise<unknown>;
}

export interface QueueSchedulerExtension {
  sync?(): Promise<unknown>;
}

export interface TransportExtension {
  readonly kind: "ws" | "stdio" | "remote" | string;
  broadcast(event: Record<string, unknown>): void;
}

export interface UiExtension {
  readonly kind: "desktop-panel" | "web" | "mobile" | string;
  supportsThirdPartyHtml: boolean;
}

export interface CoreExtensionDeps {
  models: ModelProviderExtension;
  tools: ToolProviderExtension;
  skills: SkillProviderExtension;
  sessions: SessionStoreExtension;
  storage: StorageExtension;
  sandbox: SandboxExtension;
  approvals: ApprovalExtension;
  loop: AgentLoopExtension;
  dag: DagSchedulerExtension;
  scheduler: QueueSchedulerExtension;
  transport: TransportExtension;
  ui: UiExtension;
}

/**
 * 注册默认实现。每类使用 setDefaultExtension，测试/后续插件可替换并在 stop 后恢复。
 * tools/skills 是多实现扩展点，同时保留默认实现供解析。
 */
export function coreExtensionImplementations(deps: CoreExtensionDeps): Array<[string, unknown]> {
  return [
    ["models", deps.models],
    ["sessions", deps.sessions],
    ["storage", deps.storage],
    ["sandbox", deps.sandbox],
    ["approvals", deps.approvals],
    ["agent-loop", deps.loop],
    ["dag", deps.dag],
    ["scheduler", deps.scheduler],
    ["transport", deps.transport],
    ["ui", deps.ui]
  ];
}

export function registerCoreExtensions(ctx: import("./types.js").PluginContext, deps: CoreExtensionDeps): void {
  const defaults: Array<[string, unknown]> = [
    ["models", deps.models],
    ["sessions", deps.sessions],
    ["storage", deps.storage],
    ["sandbox", deps.sandbox],
    ["approvals", deps.approvals],
    ["agent-loop", deps.loop],
    ["dag", deps.dag],
    ["scheduler", deps.scheduler],
    ["transport", deps.transport],
    ["ui", deps.ui]
  ];
  for (const [point, implementation] of defaults) ctx.setDefaultExtension(point, implementation);
  ctx.registerExtension("tools", deps.tools);
  ctx.registerExtension("skills", deps.skills);
}

/** 仅供契约测试/空内核启动：明确拒绝未实现的执行能力，不返回假成功。 */
export function unavailableExtension(name: string): never {
  throw new Error(`扩展点尚未接入实现: ${name}`);
}

export type { CoreMessage };
