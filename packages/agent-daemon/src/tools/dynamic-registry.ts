import type { ToolTrace } from "./trace.js";
import type { z } from "zod";
import type { CoreTool } from "ai";
import { DynamicToolIdSchema, type SystemToolName } from "@myagent/protocol-sdk/plugin-kernel";

export type DynamicToolContext = ToolTrace & { taskId: string; abortSignal?: AbortSignal };

export interface DynamicToolDefinition {
  id: string;
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  execute: (args: unknown, context: DynamicToolContext) => Promise<unknown>;
  source: "mcp" | "plugin" | "skill" | "provider";
  pluginId: string;
  readOnly?: boolean;
}

export class DynamicToolRegistry {
  private tools = new Map<string, DynamicToolDefinition>();

  public register(tool: DynamicToolDefinition): void {
    const parsed = DynamicToolIdSchema.safeParse(tool.id);
    if (!parsed.success) throw new Error(`非法动态工具 ID: ${tool.id}`);
    if (this.tools.has(tool.id)) throw new Error(`动态工具已存在: ${tool.id}`);
    this.tools.set(tool.id, tool);
  }

  public unregisterByPlugin(pluginId: string): void {
    for (const [id, tool] of this.tools) if (tool.pluginId === pluginId) this.tools.delete(id);
  }

  public list(): DynamicToolDefinition[] {
    return [...this.tools.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  public get(id: string): DynamicToolDefinition | undefined {
    return this.tools.get(id);
  }

  /**
   * 解析专家 allowedTools：内置 ID 精确匹配；动态 ID 必须已注册。
   * 兼容旧专家的“只允许内置工具”配置；空数组仍表示没有工具。
   */
  public resolveAllowed(allowed: SystemToolName[]): DynamicToolDefinition[] {
    const resolved: DynamicToolDefinition[] = [];
    for (const name of allowed) {
      const dynamic = this.tools.get(name);
      if (dynamic) resolved.push(dynamic);
    }
    return resolved;
  }

  public toCoreTools(taskId: string, abortSignal?: AbortSignal, trace: ToolTrace = {}): Record<string, CoreTool> {
    const result: Record<string, CoreTool> = {};
    for (const definition of this.list()) {
      const modelName = definition.id.replaceAll(".", "_").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 160);
      if (result[modelName]) throw new Error(`模型工具名冲突: ${modelName}`);
      result[modelName] = {
        description: definition.description.slice(0, 2000),
        parameters: definition.inputSchema,
        execute: async (args, options) => {
          const callSignal = options?.abortSignal;
          const signal = abortSignal && callSignal && callSignal !== abortSignal
            ? AbortSignal.any([abortSignal, callSignal]) : callSignal ?? abortSignal;
          signal?.throwIfAborted();
          return definition.execute(args, { ...trace, taskId, toolCallId: options?.toolCallId, abortSignal: signal });
        }
      } as CoreTool;
    }
    return result;
  }
}

export { jsonSchemaToZod } from "./tool-schema.js";
