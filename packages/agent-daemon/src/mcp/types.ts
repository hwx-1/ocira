import type { ToolTrace } from "../tools/trace.js";
import type { z } from "zod";

export interface McpServerConfig {
  /** 来源限定的插件记录 ID。 */
  pluginId: string;
  /** 可选：用户/Bot MCP 服务器配置 ID，用于绑定 0o600 本机凭证库。 */
  serverId?: string;
  name: string;
  command?: string;
  url?: string;
  args?: string[];
  cwd?: string;
  /** Internal only. Set by the managed npm deployment after verifying its content digest. */
  managedNodeRoot?: string;
  /** Internal only. Set by BotMcpSession after explicit desktop human approval for user-configured CLI servers (npx/uvx). */
  hostProcess?: boolean;
  /** Internal only. Enables Ocira's 0o600 OAuth/Bearer credential vault for HTTP MCP connections. */
  useAuthStore?: boolean;
  /** Host-only callback to launch the user's system browser during OAuth 2.1 authorization. */
  openBrowser?: (authUrl: string) => void | Promise<void>;
  /** 用户在配置中显式声明的环境变量；不会继承 Daemon 的密钥。 */
  env?: Record<string, string>;
  enabled?: boolean;
  timeoutMs?: number;
  /** 授权缓存绑定的插件版本/清单指纹；未知时仅允许 once/session。 */
  pluginVersion?: string;
  /** Host-only live grant check. Never serialized into plugin IPC. */
  current?: () => boolean;
  /** Registered plugins use a discovery-only client. Recheck the reviewed
   * deployment and launch grants before each private execution client. */
  verifyLaunch?: () => void;
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface McpToolDescriptor extends McpToolDefinition {
  pluginId: string;
  serverName: string;
  /** mcp:<sourceId>:<tool>，符合 DynamicToolIdSchema。 */
  qualifiedId: string;
  /** 模型函数字段使用下划线；由调用方检查冲突。 */
  modelFunctionName: string;
}

export interface McpToolResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  isError?: boolean;
  structuredContent?: unknown;
}

export type { ToolTrace };

export type McpApprovalHandler = (request: ToolTrace & {
  abortSignal?: AbortSignal;
  endpoint?: string;
  startProcess?: { command: string; args: string[]; cwd: string };
  phase?: "connect" | "call";
  pluginId: string;
  serverName: string;
  toolName: string;
  args: unknown;
  readOnly: boolean;
  taskId?: string;
  riskLevel?: "medium" | "high";
}) => Promise<boolean | { approved: boolean; scope?: "once" | "session" | "plugin-version"; reason?: string }>;

export interface McpAuditSink {
  (entry: { pluginId: string; action: "process_started" | "process_exited" | "tool_called"; decision: "allowed" | "denied" | "recorded"; summary: string }): void;
}

export type McpToolEventSink = (event: ToolTrace & {
  taskId: string;
  pluginId: string;
  serverName: string;
  toolName: string;
  phase: "started" | "completed" | "failed" | "denied";
  args?: unknown;
  result?: unknown;
  error?: string;
  durationMs?: number;
}) => void;

export type McpInputSchema = z.ZodTypeAny;

/** Issued by the host for one attempt or chat turn, never from model input. */
export interface McpExecutionScope {
  lifetime: AbortSignal;
  check: () => void;
}

export interface McpCallContext extends ToolTrace {
  taskId?: string;
  riskLevel?: "medium" | "high";
  abortSignal?: AbortSignal;
  timeoutMs?: number;
}

/** Transport contract. Process ownership is internal to each client. */
export interface McpClient {
  start(): Promise<void>;
  listTools(): Promise<{ tools: McpToolDefinition[] }>;
  callTool(name: string, args: unknown, timeoutMs: number, signal?: AbortSignal): Promise<McpToolResult>;
  stop(): void;
  isRunning(): boolean;
  pid(): number | undefined;
}

export type McpClientFactory = (config: McpServerConfig,
  onExit: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void) => McpClient;
