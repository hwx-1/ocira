import { isDeepStrictEqual } from "node:util";
import type {
  McpAuditSink, McpClient, McpClientFactory, McpExecutionScope,
  McpServerConfig, McpToolDefinition, McpToolDescriptor
} from "./types.js";

interface Worker {
  config: McpServerConfig;
  lifetime: AbortSignal;
  client: McpClient;
  ready: Promise<McpToolDefinition[]>;
  close: () => void;
}

const MAX_WORKERS = 16;

/** Discovery is shared, execution is private. A model-supplied task or chat ID
 * cannot join another task's subprocess or borrow its HTTP MCP session. */
export class McpExecutionPool {
  private readonly workers = new Set<Worker>();

  constructor(
    private readonly create: McpClientFactory,
    private readonly audit?: McpAuditSink,
    private readonly onToolsChanged?: (pluginId: string) => void
  ) {}

  stop(pluginId: string) {
    for (const worker of this.workers) {
      if (worker.config.pluginId === pluginId) worker.close();
    }
  }

  private acquire(config: McpServerConfig, lifetime: AbortSignal): Worker {
    lifetime.throwIfAborted();
    for (const worker of this.workers) {
      if (worker.config === config && worker.lifetime === lifetime) return worker;
    }
    if (this.workers.size >= MAX_WORKERS) throw new Error("MCP 并发执行已达上限，请稍后重试");
    config.verifyLaunch?.();
    if (config.current?.() === false) throw new Error("MCP 服务授权已失效");
    const pluginId = config.pluginId;
    const close = () => {
      if (!this.workers.delete(worker)) return;
      lifetime.removeEventListener("abort", close);
      worker.client.stop();
      this.audit?.({ pluginId, action: "process_exited", decision: "recorded", summary: "结束独立 MCP 执行连接" });
    };
    const client = this.create(config, close);
    client.onToolsChanged = () => this.onToolsChanged?.(pluginId);
    const worker: Worker = { config, lifetime, close, client, ready: Promise.resolve([]) };
    this.workers.add(worker);
    lifetime.addEventListener("abort", close, { once: true });
    worker.ready = (async () => {
      await client.start();
      if (!this.workers.has(worker) || config.current?.() === false) throw new Error("MCP 服务在启动期间已变化");
      this.audit?.({ pluginId, action: "process_started", decision: "allowed", summary: "启动独立 MCP 执行连接" });
      return (await client.listTools()).tools;
    })().catch(error => { close(); throw error; });
    return worker;
  }

  /** Called only after review. Never send arguments to the discovery client,
   * including on launch failure, changed schema, revocation or exhaustion. */
  clientFor(config: McpServerConfig, tool: McpToolDescriptor, current: () => boolean,
    scope?: McpExecutionScope): Pick<McpClient, "callTool"> {
    return { callTool: async (name, args, timeoutMs, signal) => {
      const check = () => {
        signal?.throwIfAborted();
        scope?.lifetime.throwIfAborted();
        scope?.check();
        if (name !== tool.name || !current()) throw new Error("MCP 服务或授权已变化");
      };
      check();
      // A direct tool without a session lifetime receives a single-use worker.
      const lifetime = scope?.lifetime ?? AbortSignal.any(signal ? [signal] : []);
      const worker = this.acquire(config, lifetime);
      try {
        const available = await worker.ready;
        check();
        if (!this.workers.has(worker) || !worker.client.isRunning()) throw new Error("MCP 执行连接已关闭");
        const match = available.find(item => item.name === tool.name);
        const { pluginId: _id, serverName: _server, qualifiedId: _qualified, modelFunctionName: _fn, ...definition } = tool;
        if (!match || !isDeepStrictEqual(match, definition)) {
          worker.close();
          throw new Error("MCP 工具定义已变化，请重新发现后再批准");
        }
        const result = await worker.client.callTool(name, args, timeoutMs, signal);
        check();
        if (!this.workers.has(worker)) throw new Error("MCP 执行期间连接已关闭，结果已丢弃");
        return result;
      } finally {
        if (!scope || signal?.aborted || !worker.client.isRunning() || !current()) worker.close();
      }
    } };
  }
}
