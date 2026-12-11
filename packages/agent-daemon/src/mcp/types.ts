import type { z } from "zod";

export interface McpServerConfig {
  /** 来源限定的插件记录 ID。 */
  pluginId: string;
  name: string;
  command: string;
  args?: string[];
  cwd?: string;
  /** 用户在配置中显式声明的环境变量；不会继承 Daemon 的密钥。 */
  env?: Record<string, string>;
  enabled?: boolean;
  timeoutMs?: number;
  /** 授权缓存绑定的插件版本/清单指纹；未知时仅允许 once/session。 */
  pluginVersion?: string;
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

export type McpApprovalHandler = (request: {
  pluginId: string;
  serverName: string;
  toolName: string;
  args: unknown;
  readOnly: boolean;
  taskId?: string;
  riskLevel?: "medium" | "high";
}) => Promise<boolean | { approved: boolean; scope?: "once" | "session" | "plugin-version" }>;

export interface McpAuditSink {
  (entry: { pluginId: string; action: "process_started" | "process_exited" | "tool_called"; decision: "allowed" | "denied" | "recorded"; summary: string }): void;
}

export type McpToolEventSink = (event: {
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
