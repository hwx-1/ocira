import { describe, expect, it } from "vitest";
import { DynamicToolRegistry, jsonSchemaToZod } from "./tool-registry.js";

describe("DynamicToolRegistry", () => {
  it("keeps nested required fields, integer bounds and additionalProperties", () => {
    const schema = jsonSchemaToZod({ type: "object", required: ["jobs"], properties: {
      jobs: { type: "array", minItems: 1, items: { type: "object", required: ["count"], additionalProperties: false,
        properties: { count: { type: "integer", minimum: 1 } } } }
    } });
    expect(schema.safeParse({ jobs: [{ count: 1 }] }).success).toBe(true);
    for (const jobs of [[], [{}], [{ count: 1.5 }], [{ count: 0 }], [{ count: 1, extra: 2 }]]) {
      expect(schema.safeParse({ jobs }).success).toBe(false);
    }
  });

  it("注册来源限定工具并转换为 AI SDK 工具，停用插件可整体移除", async () => {
    const registry = new DynamicToolRegistry();
    registry.register({
      id: "mcp:abc123:echo",
      name: "echo",
      description: "echo tool",
      inputSchema: jsonSchemaToZod({ type: "object", properties: { text: { type: "string" } }, required: ["text"] }),
      execute: async (args) => ({ args }),
      source: "mcp",
      pluginId: "plugin-a"
    });
    expect(registry.resolveAllowed(["mcp:abc123:echo"] as never)).toHaveLength(1);
    const tools = registry.toCoreTools("task-1");
    expect(tools.mcp_abc123_echo).toBeDefined();
    await expect(tools.mcp_abc123_echo.execute?.({ text: "hi" }, { toolCallId: "1", messages: [] } as never)).resolves.toEqual({ args: { text: "hi" } });

    registry.unregisterByPlugin("plugin-a");
    expect(registry.list()).toHaveLength(0);
    expect(registry.resolveAllowed(["mcp:abc123:echo"] as never)).toHaveLength(0);
  });

  it("拒绝非法 ID 和重复注册", () => {
    const registry = new DynamicToolRegistry();
    const tool = {
      id: "../bad",
      name: "bad",
      description: "",
      inputSchema: jsonSchemaToZod(undefined),
      execute: async () => undefined,
      source: "mcp" as const,
      pluginId: "p"
    };
    expect(() => registry.register(tool)).toThrow(/非法/);
    registry.register({ ...tool, id: "mcp:abc:ok" });
    expect(() => registry.register({ ...tool, id: "mcp:abc:ok" })).toThrow(/已存在/);
  });
});
