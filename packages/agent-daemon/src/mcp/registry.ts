import { McpHttpClient } from "./http-client.js";
import { McpStdioClient } from "./client.js";
import type { McpExecutionScope, McpApprovalHandler, McpAuditSink, McpServerConfig, McpToolEventSink, McpClientFactory, McpCallContext } from "./types.js";
import { ToolGrants } from "./grants.js";
import { McpServerPool } from "./server-pool.js";
import { McpToolInvoker } from "./invocation.js";

/** Compose one transport pool and one grant store per manager. */
export class McpManager {
  private readonly servers: McpServerPool;
  private readonly invoker: McpToolInvoker;

  constructor(
    approve?: McpApprovalHandler,
    private readonly audit?: McpAuditSink,
    public onUnexpectedExit?: (pluginId: string, error: string) => void,
    emitToolEvent?: McpToolEventSink,
    createClient: McpClientFactory = (config, onExit) => config.url
      ? new McpHttpClient(config) : new McpStdioClient(config, onExit)
  ) {
    const grants = new ToolGrants();
    this.servers = new McpServerPool(createClient, id => grants.clear(id),
      (id, error) => this.onUnexpectedExit?.(id, error), audit);
    this.invoker = new McpToolInvoker(this.servers, grants, approve, audit, emitToolEvent);
  }

  /** Reuse only the registered catalog. The caller owns its grants and execution lifetime. */
  scopedCaller(approve: McpApprovalHandler, emit: McpToolEventSink, scope?: McpExecutionScope) {
    const invoker = new McpToolInvoker(this.servers, new ToolGrants(), approve, this.audit, emit, scope);
    return { callTool: invoker.call.bind(invoker) };
  }

  startServer(config: McpServerConfig) { return this.servers.startServer(config); }
  stopServer(pluginId: string) { this.servers.stopServer(pluginId); }
  listTools(pluginId?: string) { return this.servers.listTools(pluginId); }
  serverIds() { return this.servers.serverIds(); }
  status(pluginId: string) { return this.servers.status(pluginId); }
  shutdown() { return this.servers.shutdown(); }

  callTool(qualifiedId: string, args: unknown, context: McpCallContext = {}) {
    return this.invoker.call(qualifiedId, args, context);
  }
}

export { sourceToken, toModelFunctionName } from "./tool-identity.js";
