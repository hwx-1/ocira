import { z } from "zod";
import type { CoreTool } from "ai";
import { DynamicToolIdSchema, type SystemToolName } from "@myagent/protocol-sdk/plugin-kernel";

export interface DynamicToolDefinition {
  id: string;
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  execute: (args: unknown, context: { taskId: string; abortSignal?: AbortSignal }) => Promise<unknown>;
  source: "mcp" | "plugin" | "skill" | "provider";
  pluginId: string;
  readOnly?: boolean;
}

function jsonSchemaToZod(schema: Record<string, unknown> | undefined): z.ZodTypeAny {
  if (!schema || schema.type !== "object" || !schema.properties || typeof schema.properties !== "object") {
    return z.record(z.string(), z.unknown()).default({});
  }
  const properties = schema.properties as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, raw] of Object.entries(properties)) {
    let field: z.ZodTypeAny;
    switch (raw.type) {
      case "string":
        field = z.string();
        if (Array.isArray(raw.enum)) field = z.enum(raw.enum.map(String) as [string, ...string[]]);
        if (typeof raw.description === "string") field = field.describe(raw.description);
        break;
      case "number":
      case "integer":
        field = z.number();
        if (typeof raw.description === "string") field = field.describe(raw.description);
        break;
      case "boolean":
        field = z.boolean();
        break;
      case "array":
        field = z.array(z.unknown());
        break;
      case "object":
        field = z.record(z.string(), z.unknown());
        break;
      default:
        field = z.unknown();
    }
    shape[key] = required.has(key) ? field : field.optional();
  }
  return z.object(shape).passthrough();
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

  public toCoreTools(taskId: string, abortSignal?: AbortSignal): Record<string, CoreTool> {
    const result: Record<string, CoreTool> = {};
    for (const definition of this.list()) {
      const modelName = definition.id.replaceAll(".", "_").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 160);
      if (result[modelName]) throw new Error(`模型工具名冲突: ${modelName}`);
      result[modelName] = {
        description: definition.description.slice(0, 2000),
        parameters: definition.inputSchema,
        execute: async (args) => definition.execute(args, { taskId, abortSignal })
      } as CoreTool;
    }
    return result;
  }
}

export { jsonSchemaToZod };
