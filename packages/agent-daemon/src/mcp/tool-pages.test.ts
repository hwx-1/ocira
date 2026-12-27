import { expect, it, vi } from "vitest";
import { tool } from "ai";
import { z } from "zod";
import { McpToolPages } from "./tool-pages.js";
import { BotMcpSession } from "./bot-session.js";
import { McpManager, sourceToken } from "./registry.js";

it("keeps the latest page per server, rejects late discovery, and bounds a cross-service operation", () => {
  const pages = new McpToolPages();
  const dummy = tool({ parameters: z.object({}), execute: async () => "ok" });
  const slow = pages.begin("a");
  const latest = pages.begin("a");
  latest.publish({ current: dummy });
  expect(() => slow.publish({ stale: dummy })).toThrow(/工具页/);
  expect(pages.lookup("a", "constructor")).toBeUndefined();
  pages.begin("b").publish({ b: dummy });
  expect(pages.lookup("a", "current")).toBe(dummy);
  pages.begin("c").publish({ c: dummy });
  expect(pages.snapshot()).toEqual({ b: dummy, c: dummy });
  expect(() => latest.assertCurrent()).toThrow(/工具页/);
  pages.begin("b").publish({});
  expect(pages.snapshot()).toEqual({ c: dummy });
});

it.each([false, true])("invalidates an in-flight approval when the selected page changes (fixed=%s)", async fixed => {
  const callTool = vi.fn(async () => ({ content: [] }));
  const manager = new McpManager(undefined, undefined, undefined, undefined, () => ({
    start: async () => {}, stop: () => {}, isRunning: () => true, pid: () => undefined, callTool,
    listTools: async () => ({ tools: Array.from({ length: 5 }, (_, i) => ({ name: "op" + i, inputSchema: { type: "object" } })) })
  }));
  const pluginId = "shared";
  const serverId = "plugin_" + sourceToken(pluginId);
  await manager.startServer({ pluginId, name: pluginId, command: "fake" });
  let finish!: (ok: boolean) => void;
  const pending = new Promise<boolean>(resolve => { finish = resolve; });
  const approve = vi.fn(() => pending);
  const session = new BotMcpSession({
    botId: "bot", taskId: "task", cwd: ".", servers: () => [], signal: new AbortController().signal,
    shared: { manager, tools: () => manager.listTools() }, approve, record: () => {}, emit: () => {}
  });
  try {
    const tools = session.forNode({}, undefined, () => true, { fixed })!;
    const ctx = { toolCallId: "test", messages: [] };
    const discover = (offset: number) => tools().bot_mcp_connect.execute!({ serverId, offset }, ctx);
    const first = await discover(0);
    expect(first.loaded).toHaveLength(4);
    const name = first.loaded[0];
    const old = tools()[name];
    const running = fixed ? tools().bot_mcp_call.execute!({ serverId, name, args: {} }, ctx) : old.execute!({}, ctx);
    expect(approve).toHaveBeenCalledOnce();
    expect((await discover(first.nextOffset)).loaded).toHaveLength(1);
    finish(true);
    if (fixed) await expect(running).resolves.toMatchObject({ isError: true });
    else {
      await expect(running).rejects.toThrow(/工具页/);
      await expect(old.execute!({}, ctx)).rejects.toThrow(/工具页/);
    }
    expect(callTool).not.toHaveBeenCalled();
    expect(approve).toHaveBeenCalledOnce();
  } finally { session.close(); await manager.shutdown(); }
});
