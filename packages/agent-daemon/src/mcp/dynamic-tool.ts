import { jsonSchemaToZod, type DynamicToolDefinition } from "../tools/dynamic-registry.js";
import type { McpManager } from "./registry.js";
import type { McpToolDescriptor } from "./types.js";

/** Global plugins and task-local Bot servers share the exact same call path. */
export function mcpDynamicTool(
  manager: Pick<McpManager, "callTool">,
  tool: McpToolDescriptor,
  beforeCall?: (taskId: string, name: string) => void
): DynamicToolDefinition {
  return {
    id: tool.qualifiedId,
    name: tool.name,
    description: tool.description ?? "MCP tool " + tool.name,
    inputSchema: jsonSchemaToZod(tool.inputSchema),
    source: "mcp",
    pluginId: tool.pluginId,
    readOnly: tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true,
    execute: async (args, context) => {
      beforeCall?.(context.taskId, tool.modelFunctionName);
      return manager.callTool(tool.qualifiedId, args, context);
    }
  };
}
