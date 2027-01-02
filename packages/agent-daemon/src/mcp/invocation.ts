import { boundToolResult } from "./tool-result.js";
import { redactPluginMetadata } from "../tools/metadata.js";
import type { McpExecutionScope, McpApprovalHandler, McpAuditSink, McpToolResult, McpToolEventSink, McpCallContext } from "./types.js";
import type { ToolGrants } from "./grants.js";
import type { McpServerPool } from "./server-pool.js";

export class McpToolInvoker {
  constructor(
    private readonly servers: Pick<McpServerPool, "resolve">,
    private readonly grants: ToolGrants,
    private readonly approve?: McpApprovalHandler,
    private readonly audit?: McpAuditSink,
    private readonly emitToolEvent?: McpToolEventSink,
    private readonly scope?: McpExecutionScope
  ) {}

  async call(qualifiedId: string, args: unknown, context: McpCallContext = {}): Promise<McpToolResult> {
    context.abortSignal?.throwIfAborted();
    this.scope?.lifetime.throwIfAborted();
    this.scope?.check();
    const { tool, client, version, isCurrent } = this.servers.resolve(qualifiedId, this.scope);
    if (!isCurrent()) throw new Error("MCP 服务授权已失效");
    const readOnly = tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true;
    const startedAt = Date.now();
    const taskId = context.taskId;
    const eventBase = {
      pluginId: tool.pluginId, serverName: tool.serverName, toolName: tool.name,
      round: context.round, nodeId: context.nodeId, attemptId: context.attemptId, toolCallId: context.toolCallId
    };
    if (taskId) this.emitToolEvent?.({ ...eventBase, taskId, phase: "started", args: redactPluginMetadata(args) });
    let denied = false;
    try {
      const grant = this.grants.lookup(qualifiedId, args, version, taskId, {
        readOnly,
        pluginId: tool.pluginId
      });
      if (grant.scope) {
        const scopeLabel =
          grant.scope === "server-readonly" ? "服务只读" :
          grant.scope === "tool" ? "工具级" :
          grant.scope === "session" ? "本会话" : "插件版本";
        this.audit?.({
          pluginId: tool.pluginId,
          action: "tool_called",
          decision: "allowed",
          summary: `沿用${scopeLabel}授权 ${tool.name}`
        });
      } else if (this.approve) {
        const decision = await this.approve({
          ...eventBase,
          phase: "call",
          abortSignal: context.abortSignal,
          args,
          readOnly,
          taskId: context.taskId,
          riskLevel: context.riskLevel ?? (readOnly ? "medium" : "high")
        });
        context.abortSignal?.throwIfAborted();
        if (!isCurrent()) throw new Error("MCP 服务在审批期间已变化");
        const approved = typeof decision === "boolean" ? decision : decision.approved;
        const scope = typeof decision === "boolean" ? "once" : decision.scope ?? "once";
        const reason = typeof decision === "boolean" ? undefined : decision.reason;
        if (!approved) {
          this.audit?.({ pluginId: tool.pluginId, action: "tool_called", decision: "denied", summary: `拒绝 ${tool.name}` });
          denied = true;
          throw new Error(reason || `用户拒绝 MCP 工具调用: ${tool.name}`);
        }
        if (scope !== "permanent-readonly" && scope !== "permanent-tool") {
          this.grants.remember(grant, scope, version, taskId);
        }
      } else {
        denied = true;
        throw new Error(`MCP 工具 ${tool.name} 需要审批处理器，默认拒绝`);
      }
      context.abortSignal?.throwIfAborted();
      if (!isCurrent()) throw new Error("MCP 服务在调用前已变化");
      const result = await client.callTool(tool.name, args, context.timeoutMs ?? 60_000, context.abortSignal);
      context.abortSignal?.throwIfAborted();
      if (!isCurrent()) throw new Error("MCP 服务在调用期间已变化，结果已丢弃");
      const normalized = boundToolResult(result);
      this.audit?.({ pluginId: tool.pluginId, action: "tool_called", decision: "allowed", summary: `调用 ${tool.name}` });
      if (taskId) {
        this.emitToolEvent?.({
          ...eventBase,
          taskId,
          phase: normalized.isError ? "failed" : "completed",
          result: redactPluginMetadata(normalized.content),
          ...(normalized.isError ? { error: "MCP Server 返回 isError" } : {}),
          durationMs: Date.now() - startedAt
        });
      }
      return normalized;
    } catch (error) {
      if (taskId) this.emitToolEvent?.({
        ...eventBase,
        taskId,
        phase: denied ? "denied" : "failed",
        error: String(error instanceof Error ? error.message : error).slice(0, 2000),
        durationMs: Date.now() - startedAt
      });
      throw error;
    }
  }
}
