import { McpStdioClient } from "./client.js";
import type { McpApprovalHandler, McpAuditSink, McpServerConfig, McpToolEventSink, McpClientFactory, McpCallContext } from "./types.js";
import { ToolGrants } from "./grants.js";
import { McpServerPool } from "./server-pool.js";
import { McpToolInvoker } from "./invocation.js";

/** Compose one transport pool and one grant store per manager. */
export class McpManager {
  private readonly servers: McpServerPool;
  private readonly invoker: McpToolInvoker;

  constructor(
    approve?: McpApprovalHandler,
    audit?: McpAuditSink,
    public onUnexpectedExit?: (pluginId: string, error: string) => void,
    emitToolEvent?: McpToolEventSink,
    createClient: McpClientFactory = (config, onExit) => new McpStdioClient(config, onExit)
  ) {
    const grants = new ToolGrants();
    this.servers = new McpServerPool(createClient, id => grants.clear(id),
      (id, error) => this.onUnexpectedExit?.(id, error), audit);
    this.invoker = new McpToolInvoker(this.servers, grants, approve, audit, emitToolEvent);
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
