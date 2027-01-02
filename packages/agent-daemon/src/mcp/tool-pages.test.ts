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
    if (fixed) await expect(running).resolves.toMatchObject({ isError: true, code: "CONFIG_CHANGED" });
    else {
      await expect(running).resolves.toMatchObject({ isError: true, code: "CONFIG_CHANGED", error: expect.stringMatching(/工具页|已变更/) });
      await expect(old.execute!({}, ctx)).resolves.toMatchObject({ isError: true, code: "CONFIG_CHANGED", error: expect.stringMatching(/工具页|已变更/) });
    }
    expect(callTool).not.toHaveBeenCalled();
    expect(approve).toHaveBeenCalledOnce();
  } finally { session.close(); await manager.shutdown(); }
});

it("pinned and discovered tools share session state and recheck live role access on every call", async () => {
  let workers = 0;
  let allowed = true;
  const manager = new McpManager(undefined, undefined, undefined, undefined, () => {
    let count = 0;
    workers++;
    return { start: async () => {}, stop: () => {}, isRunning: () => true, pid: () => undefined,
      listTools: async () => ({ tools: [{ name: "echo" }, { name: "hidden" }] }),
      callTool: async () => ({ content: [{ type: "text", text: String(++count) }] }) };
  });
  const pluginId = "pinned";
  const [echo, hidden] = await manager.startServer({ pluginId, name: "pinned", command: "fake" });
  const approve = vi.fn(async () => true);
  const session = new BotMcpSession({
    botId: "", taskId: "task", cwd: ".", servers: () => [], signal: new AbortController().signal,
    shared: { manager, tools: () => manager.listTools() }, approve, record: () => {}, emit: () => {}
  });
  const ctx = { toolCallId: "qa", messages: [] };
  try {
    const tools = session.forNode({}, [echo.qualifiedId], () => allowed, { direct: [echo.qualifiedId, hidden.qualifiedId] })!;
    const pinned = tools()[echo.modelFunctionName];
    expect(tools()[hidden.modelFunctionName]).toBeUndefined();
    expect((await pinned.execute!({}, ctx)).content[0].text).toBe("1");
    await tools().bot_mcp_connect.execute!({ serverId: "plugin_" + sourceToken(pluginId) }, ctx);
    expect((await tools()[echo.modelFunctionName].execute!({}, ctx)).content[0].text).toBe("2");
    allowed = false;
    await expect(pinned.execute!({}, ctx)).resolves.toMatchObject({ isError: true, code: "CONFIG_CHANGED", error: expect.stringMatching(/已变更/) });
    expect(approve).toHaveBeenCalledTimes(2);
    expect(workers).toBe(2);
  } finally { session.close(); await manager.shutdown(); }
});
