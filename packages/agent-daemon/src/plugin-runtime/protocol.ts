import type { PluginIpcRequest, PluginIpcResponse } from "@myagent/protocol-sdk/plugin-kernel";

export interface PluginHostAdapter {
  /** 插件 → Daemon：能力请求；必须由 CapabilityBroker 授权后执行。 */
  onCapability(request: PluginIpcRequest): Promise<unknown>;
  /** 插件 → Daemon：注册工具/模型/服务等运行时描述。 */
  onRegister?(request: PluginIpcRequest): Promise<unknown>;
  onEvent?(event: string, payload: unknown): void;
  onExit?(code: number | null, signal: NodeJS.Signals | null): void;
}

/** 子进程入口只需实现这个 handler；MyAgent 与 DSH 适配器共用传输层。 */
export type PluginChildHandler = (params: {
  method: string;
  params: unknown;
  request: PluginIpcRequest;
  callHost: (method: string, params?: unknown) => Promise<unknown>;
  signal: AbortSignal;
}) => Promise<unknown>;

export function encodeIpcMessage(message: PluginIpcRequest | PluginIpcResponse): string {
  return `${JSON.stringify(message)}\n`;
}

export { LineProtocolParser } from "../tools/line-protocol.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
