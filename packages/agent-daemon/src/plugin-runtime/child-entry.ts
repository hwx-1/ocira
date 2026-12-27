import {
  PLUGIN_IPC_PROTOCOL_VERSION,
  type PluginIpcRequest,
  type PluginIpcResponse
} from "@myagent/protocol-sdk/plugin-kernel";
import { encodeIpcMessage, LineProtocolParser, type PluginChildHandler } from "./protocol.js";

/**
 * 插件子进程通用入口。具体插件通过 createPluginMain(handler) 接入；
 * 不读取 Daemon 数据库、云会话或内部服务，只能向宿主发 capability.* 请求。
 */
export function createPluginMain(
  handler: PluginChildHandler,
  hooks: { onShutdown?: () => void | Promise<void> } = {}
): void {
  const pending = new Map<string | number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const parser = new LineProtocolParser((message) => void onMessage(message));

  function send(message: PluginIpcRequest | PluginIpcResponse) {
    process.stdout.write(encodeIpcMessage(message));
  }

  function callHost(method: string, params?: unknown, correlationId?: string): Promise<unknown> {
    const id = `child-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ protocol: PLUGIN_IPC_PROTOCOL_VERSION, id, method: `capability.${method}`, params, correlationId });
    });
  }

  async function onMessage(value: unknown): Promise<void> {
    if (!value || typeof value !== "object") return;
    const message = value as PluginIpcRequest & PluginIpcResponse;
    if (message.protocol !== PLUGIN_IPC_PROTOCOL_VERSION) return;
    if (message.method === undefined && message.id !== undefined) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${message.error.code}: ${message.error.message}`));
      else waiter.resolve(message.result);
      return;
    }
    if (typeof message.method !== "string" || message.id === undefined) return;
    let result: unknown;
    let error: PluginIpcResponse["error"];
    try {
      if (message.method === "plugin.hello") {
        result = { ok: true, protocol: PLUGIN_IPC_PROTOCOL_VERSION };
      } else if (message.method === "plugin.shutdown") {
        await hooks.onShutdown?.();
        result = { ok: true };
        send({ protocol: PLUGIN_IPC_PROTOCOL_VERSION, id: message.id, result });
        setTimeout(() => process.exit(0), 10);
        return;
      } else {
        result = await handler({
          method: message.method,
          params: message.params,
          request: message,
          callHost: (method, params) => callHost(method, params, message.correlationId),
          signal: new AbortController().signal
        });
      }
    } catch (caught) {
      error = {
        code: "INTERNAL_ERROR",
        message: caught instanceof Error ? caught.message.slice(0, 2000) : String(caught).slice(0, 2000)
      };
    }
    send({ protocol: PLUGIN_IPC_PROTOCOL_VERSION, id: message.id, result, error });
  }

  process.stdin.on("data", (chunk) => parser.push(chunk));
  process.stdin.on("end", () => process.exit(0));
  process.on("uncaughtException", (error) => {
    process.stderr.write(`[plugin-child] uncaught: ${error.message}\n`);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    process.stderr.write(`[plugin-child] rejection: ${String(reason)}\n`);
    process.exit(1);
  });
}
