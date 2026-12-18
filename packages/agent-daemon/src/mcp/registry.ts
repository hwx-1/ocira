import { createHash } from "node:crypto";
import { redactPluginMetadata } from "../plugin-runtime/broker.js";
import { McpStdioClient } from "./client.js";
import type { McpApprovalHandler, McpAuditSink, McpServerConfig, McpToolDescriptor, McpToolResult, McpToolEventSink } from "./types.js";

interface ServerEntry {
  config: McpServerConfig;
  client: McpStdioClient;
  tools: McpToolDescriptor[];
  status: "stopped" | "starting" | "running" | "error";
  lastError?: string;
}

interface ToolGrant {
  scope: "session" | "plugin-version";
  pluginVersion: string;
  argsHash: string;
  taskId?: string;
}

const MAX_RESULT_CHARS = 60_000;

function safeMetadata(value: unknown): unknown {
  return redactPluginMetadata(value);
}

function sourceToken(pluginId: string): string {
  return createHash("sha256").update(pluginId).digest("hex").slice(0, 12);
}

export function toModelFunctionName(qualifiedId: string): string {
  return qualifiedId.replaceAll(".", "_").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 160);
}

export class McpManager {
  private servers = new Map<string, ServerEntry>();
  private modelNameOwners = new Map<string, string>();
  private grants = new Map<string, ToolGrant>();

  constructor(
    private readonly approve?: McpApprovalHandler,
    private readonly audit?: McpAuditSink,
    /** 运行时协调器据此立即移除动态工具；不在回调内自动重启，避免崩溃循环。 */
    public onUnexpectedExit?: (pluginId: string, error: string) => void,
    private readonly emitToolEvent?: McpToolEventSink
  ) {}

  public async startServer(config: McpServerConfig): Promise<McpToolDescriptor[]> {
    const key = config.pluginId;
    const existing = this.servers.get(key);
    if (existing?.status === "running") {
      if (existing.config.pluginVersion !== config.pluginVersion) this.clearGrants(key);
      existing.config = config;
      return existing.tools;
    }
    this.clearGrants(key);
    const client = new McpStdioClient(config, (code, signal, stderr) => {
      const current = this.servers.get(key);
      if (!current || current.client !== client || current.status === "stopped") return;
      for (const tool of current.tools) {
        if (this.modelNameOwners.get(tool.modelFunctionName) === tool.qualifiedId) {
          this.modelNameOwners.delete(tool.modelFunctionName);
        }
      }
      current.tools = [];
      current.status = "error";
      this.clearGrants(key);
      current.lastError = `MCP Server 退出 (${code ?? signal})${stderr ? `: ${stderr.slice(-400)}` : ""}`;
      this.audit?.({ pluginId: key, action: "process_exited", decision: "recorded", summary: current.lastError.slice(0, 2000) });
      this.onUnexpectedExit?.(key, current.lastError);
    });
    const entry: ServerEntry = { config, client, tools: [], status: "starting" };
    const claimed: Array<{ modelFunctionName: string; qualifiedId: string }> = [];
    this.servers.set(key, entry);
    try {
      await client.start();
      this.audit?.({ pluginId: key, action: "process_started", decision: "allowed", summary: `启动 MCP ${config.name}` });
      const response = await client.listTools();
      const token = sourceToken(key);
      const used = new Set<string>();
      const descriptors: McpToolDescriptor[] = [];
      for (const tool of response.tools ?? []) {
        const qualifiedId = `mcp:${token}:${tool.name}`;
        const modelFunctionName = toModelFunctionName(qualifiedId);
        if (used.has(modelFunctionName)) throw new Error(`MCP 工具名冲突: ${tool.name}`);
        used.add(modelFunctionName);
        const owner = this.modelNameOwners.get(modelFunctionName);
        if (owner && owner !== qualifiedId) throw new Error(`模型函数名已被其他来源占用: ${modelFunctionName}`);
        this.modelNameOwners.set(modelFunctionName, qualifiedId);
        claimed.push({ modelFunctionName, qualifiedId });
        descriptors.push({ ...tool, pluginId: key, serverName: config.name, qualifiedId, modelFunctionName });
      }
      entry.tools = descriptors;
      entry.status = "running";
      entry.lastError = undefined;
      return entry.tools;
    } catch (error) {
      // 只释放本次启动成功声明的名字，不能误删其他来源的同名 owner。
      for (const claim of claimed) {
        if (this.modelNameOwners.get(claim.modelFunctionName) === claim.qualifiedId) {
          this.modelNameOwners.delete(claim.modelFunctionName);
        }
      }
      entry.tools = [];
      entry.status = "error";
      entry.lastError = error instanceof Error ? error.message : String(error);
      client.stop();
      throw error;
    }
  }

  public stopServer(pluginId: string): void {
    const entry = this.servers.get(pluginId);
    if (!entry) return;
    for (const tool of entry.tools) this.modelNameOwners.delete(tool.modelFunctionName);
    entry.client.stop();
    entry.tools = [];
    entry.status = "stopped";
    this.clearGrants(pluginId);
    this.audit?.({ pluginId, action: "process_exited", decision: "recorded", summary: `停止 MCP ${entry.config.name}` });
  }

  public listTools(pluginId?: string): McpToolDescriptor[] {
    if (pluginId) return [...(this.servers.get(pluginId)?.tools ?? [])];
    return [...this.servers.values()].flatMap((entry) => entry.tools);
  }

  public serverIds(): string[] {
    return [...this.servers.keys()];
  }

  public status(pluginId: string) {
    const entry = this.servers.get(pluginId);
    return entry ? {
      status: entry.status,
      lastError: entry.lastError,
      toolCount: entry.tools.length,
      running: entry.client.isRunning(),
      pid: entry.client.pid()
    } : undefined;
  }

  public async callTool(
    qualifiedId: string,
    args: unknown,
    context: { taskId?: string; riskLevel?: "medium" | "high"; abortSignal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<McpToolResult> {
    const tool = this.listTools().find((candidate) => candidate.qualifiedId === qualifiedId);
    if (!tool) throw new Error(`MCP 工具未启用或已消失: ${qualifiedId}`);
    const entry = this.servers.get(tool.pluginId)!;
    const readOnly = tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true;
    const startedAt = Date.now();
    const taskId = context.taskId;
    const eventBase = {
      pluginId: tool.pluginId,
      serverName: tool.serverName,
      toolName: tool.name
    };
    if (taskId) this.emitToolEvent?.({ ...eventBase, taskId, phase: "started", args: safeMetadata(args) });
    const argsHash = this.hashArgs(args);
    const grantKey = `${tool.qualifiedId}:${argsHash}`;
    const existingGrant = this.grants.get(grantKey);
    const version = entry.config.pluginVersion ?? "";
    const grantValid = existingGrant?.argsHash === argsHash
      && (existingGrant.scope === "session"
        ? Boolean(taskId) && existingGrant.taskId === taskId
        : existingGrant.scope === "plugin-version" && Boolean(version) && existingGrant.pluginVersion === version);
    if (existingGrant && !grantValid) this.grants.delete(grantKey);
    if (grantValid) {
      this.audit?.({
        pluginId: tool.pluginId,
        action: "tool_called",
        decision: "allowed",
        summary: `沿用${existingGrant!.scope === "session" ? "本会话" : "插件版本"}授权 ${tool.name}`
      });
    } else if (this.approve) {
      const decision = await this.approve({
        pluginId: tool.pluginId,
        serverName: tool.serverName,
        toolName: tool.name,
        args,
        readOnly,
        taskId: context.taskId,
        riskLevel: context.riskLevel ?? (readOnly ? "medium" : "high")
      });
      const approved = typeof decision === "boolean" ? decision : decision.approved;
      const scope = typeof decision === "boolean" ? "once" : decision.scope ?? "once";
      if (!approved) {
        this.audit?.({ pluginId: tool.pluginId, action: "tool_called", decision: "denied", summary: `拒绝 ${tool.name}` });
        if (taskId) this.emitToolEvent?.({ ...eventBase, taskId, phase: "denied", durationMs: Date.now() - startedAt });
        throw new Error(`用户拒绝 MCP 工具调用: ${tool.name}`);
      }
      if ((scope === "session" && taskId) || (scope === "plugin-version" && version)) {
        this.grants.set(grantKey, {
          scope,
          pluginVersion: version,
          argsHash,
          ...(scope === "session" ? { taskId } : {})
        });
      }
    } else if (!readOnly) {
      if (taskId) this.emitToolEvent?.({ ...eventBase, taskId, phase: "denied", error: "默认拒绝写入", durationMs: Date.now() - startedAt });
      throw new Error(`MCP 写入工具 ${tool.name} 需要审批处理器，默认拒绝`);
    }
    if (context.abortSignal?.aborted) throw new Error("MCP 调用已取消");
    try {
      const result = await entry.client.callTool(tool.name, args, context.timeoutMs ?? 60_000, context.abortSignal);
      const normalized = this.limitResult(result);
      this.audit?.({ pluginId: tool.pluginId, action: "tool_called", decision: "allowed", summary: `调用 ${tool.name}` });
      if (taskId) {
        this.emitToolEvent?.({
          ...eventBase,
          taskId,
          phase: normalized.isError ? "failed" : "completed",
          result: safeMetadata(normalized.content),
          ...(normalized.isError ? { error: "MCP Server 返回 isError" } : {}),
          durationMs: Date.now() - startedAt
        });
      }
      return normalized;
    } catch (error) {
      if (taskId) this.emitToolEvent?.({
        ...eventBase,
        taskId,
        phase: "failed",
        error: String(error instanceof Error ? error.message : error).slice(0, 2000),
        durationMs: Date.now() - startedAt
      });
      throw error;
    }
  }

  public async shutdown(): Promise<void> {
    for (const id of [...this.servers.keys()]) this.stopServer(id);
  }

  private hashArgs(args: unknown): string {
    let serialized: string;
    try {
      serialized = JSON.stringify(args ?? {}) ?? "null";
    } catch {
      // 不可序列化参数不能安全复用授权：每次使用不同哈希，强制重新审批。
      serialized = `unserializable:${Date.now()}:${Math.random()}`;
    }
    return createHash("sha256").update(serialized).digest("hex");
  }

  private clearGrants(pluginId: string): void {
    for (const key of this.grants.keys()) {
      if (key.startsWith(`mcp:${sourceToken(pluginId)}:`)) this.grants.delete(key);
    }
  }

  private limitResult(result: McpToolResult): McpToolResult {
    let total = 0;
    const content = [];
    for (const item of result.content ?? []) {
      const text = typeof item.text === "string" ? item.text : undefined;
      if (text) {
        const remaining = MAX_RESULT_CHARS - total;
        if (remaining <= 0) break;
        const sliced = text.slice(0, remaining);
        total += sliced.length;
        content.push({ ...item, text: sliced });
      } else {
        content.push(item);
      }
    }
    return { ...result, content, structuredContent: undefined };
  }
}
