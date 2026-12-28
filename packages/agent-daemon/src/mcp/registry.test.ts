import { boundToolResult } from "./tool-result.js";
import { DynamicToolRegistry } from "../plugin-runtime/tool-registry.js";
import { mcpDynamicTool } from "./dynamic-tool.js";
import type { McpToolEventSink } from "./types.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpManager } from "./registry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "fixtures/server.mjs");
const managers: McpManager[] = [];

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.shutdown()));
});

describe("MCP stdio 工具闭环", () => {
  it("keeps state within one attempt and never shares it with another caller of the same name", async () => {
    const audit = vi.fn();
    const verifyLaunch = vi.fn();
    const manager = new McpManager(undefined, audit);
    managers.push(manager);
    const [echo] = await manager.startServer({
      pluginId: "stateful", name: "counter", command: process.execPath, args: [serverPath, "--count"], verifyLaunch
    });
    function turn() {
      const controller = new AbortController();
      const caller = manager.scopedCaller(async () => true, () => {}, {
        lifetime: controller.signal, check: () => {}
      });
      return { close: () => controller.abort(),
        call: async () => (await caller.callTool(echo.qualifiedId, {}, { taskId: "identical" })).content[0].text };
    }
    const a = turn(), b = turn();
    expect(await Promise.all([a.call(), b.call()])).toEqual(["1", "1"]);
    expect(await a.call()).toBe("2");
    expect(verifyLaunch).toHaveBeenCalledTimes(2);
    a.close();
    await expect(a.call()).rejects.toThrow();
    expect(await b.call()).toBe("2");
    manager.stopServer("stateful");
    await expect(b.call()).rejects.toThrow(/未启用/);
    const entries = audit.mock.calls.map(([event]) => event);
    expect(entries.filter(e => e.action === "process_exited")).toHaveLength(3);
    expect(entries.filter(e => e.action === "tool_called" && e.decision === "allowed")).toHaveLength(4);
  });

  it("回答服务端同编号的 ping，仍等待真实的初始化响应", async () => {
    const manager = new McpManager();
    managers.push(manager);
    const tools = await manager.startServer({
      pluginId: "plugin-ping", name: "fixture", command: process.execPath, args: [serverPath, "--ping"], timeoutMs: 5000
    });
    expect(tools).toHaveLength(2);
  });

  it.each(["call", "task"])("cancels hanging dynamic calls through the %s signal with paired trace IDs", async source => {
    const events: Parameters<McpToolEventSink>[0][] = [];
    const manager = new McpManager(async () => true, undefined, undefined, e => events.push(e));
    managers.push(manager);
    const [echo] = await manager.startServer({
      pluginId: "plugin-cancel", name: "fixture", command: process.execPath, args: [serverPath, "--hang"]
    });
    const registry = new DynamicToolRegistry();
    registry.register(mcpDynamicTool(manager, echo));
    const task = new AbortController(), call = new AbortController();
    const trace = { round: 3, attemptId: "a", nodeId: "n" };
    const tool = registry.toCoreTools("t", task.signal, trace)[echo.modelFunctionName];
    const pending = tool.execute!({ text: "hello" }, { toolCallId: "c", messages: [], abortSignal: call.signal });
    await new Promise(resolve => setTimeout(resolve, 20));
    (source === "task" ? task : call).abort();
    await expect(pending).rejects.toThrow(/取消/);
    expect(events.map(e => e.phase)).toEqual(["started", "failed"]);
    for (const e of events) expect(e).toMatchObject({ ...trace, toolCallId: "c", taskId: "t" });
  });

  it("does not remember an approval returned after cancellation or emit duplicate denials", async () => {
    const signal = new AbortController();
    const approve = vi.fn().mockImplementationOnce(async () => {
      signal.abort();
      return { approved: true, scope: "session" };
    }).mockResolvedValue(false);
    const phases: string[] = [];
    const manager = new McpManager(approve, undefined, undefined, e => phases.push(e.phase));
    managers.push(manager);
    const [echo] = await manager.startServer({
      pluginId: "plugin-approve", name: "fixture", command: process.execPath, args: [serverPath]
    });
    const context = { taskId: "t", abortSignal: signal.signal };
    await expect(manager.callTool(echo.qualifiedId, {}, context)).rejects.toThrow();
    await expect(manager.callTool(echo.qualifiedId, {}, context)).rejects.toThrow();
    await expect(manager.callTool(echo.qualifiedId, {}, { taskId: "t" })).rejects.toThrow(/拒绝/);
    expect(approve).toHaveBeenCalledTimes(2);
    expect(phases).toEqual(["started", "failed", "started", "denied"]);
  });

  it("discovers all pages and rejects a repeated cursor without registering partial tools", async () => {
    const manager = new McpManager();
    managers.push(manager);
    const config = { pluginId: "paged", name: "paged", command: process.execPath };
    const tools = await manager.startServer({ ...config, args: [serverPath, "--paged"] });
    expect(tools.map(t => t.name)).toEqual(["echo", "write_marker"]);
    await expect(manager.startServer({ ...config, args: [serverPath, "--repeat-cursor"] })).rejects.toThrow(/分页/);
    expect(manager.listTools()).toEqual([]);
  });

  it("retains small structured results and reports omitted oversized JSON", () => {
    const result = { content: [], structuredContent: { ids: [1, 2, 3] } };
    expect(boundToolResult(result)).toEqual(result);
    const large = boundToolResult({ content: [], structuredContent: { detail: "x".repeat(65_000) } });
    expect(large.structuredContent).toBeUndefined();
    expect(large.content[0].text).toContain("已省略");
  });

  it("发现工具、调用只读/写入工具并执行审批，停用后清空", async () => {
    const approve = vi.fn(async ({ toolName }: { toolName: string }) => toolName !== "write_marker");
    const manager = new McpManager(approve);
    managers.push(manager);
    const tools = await manager.startServer({
      pluginId: "plugin-a",
      name: "fixture",
      command: process.execPath,
      args: [serverPath]
    });
    expect(tools.map((tool) => tool.name)).toEqual(["echo", "write_marker"]);
    expect(tools[0].qualifiedId).toMatch(/^mcp:[a-f0-9]{12}:echo$/);

    const result = await manager.callTool(tools[0].qualifiedId, { text: "hello" });
    expect(result.content[0].text).toBe("hello");
    await expect(manager.callTool(tools[1].qualifiedId, { text: "no" })).rejects.toThrow(/拒绝/);
    expect(approve).toHaveBeenCalledTimes(2);

    manager.stopServer("plugin-a");
    expect(manager.listTools()).toHaveLength(0);
    expect(manager.status("plugin-a")?.status).toBe("stopped");
  }, 30_000);

  it("未提供审批器时拒绝调用，不信任服务自报的只读提示", async () => {
    const manager = new McpManager();
    managers.push(manager);
    const tools = await manager.startServer({
      pluginId: "plugin-b",
      name: "fixture",
      command: process.execPath,
      args: [serverPath]
    });
    await expect(manager.callTool(tools[1].qualifiedId, {})).rejects.toThrow(/默认拒绝/);
    await expect(manager.callTool(tools[0].qualifiedId, { text: "ok" })).rejects.toThrow(/默认拒绝/);
  }, 30_000);

  it("子进程只获得显式 env，不继承云会话或其他厂商 Key", async () => {
    process.env.CLOUD_REFRESH_TOKEN = "must-not-pass";
    process.env.MYAGENT_CLOUD_GATEWAY_KEY = "must-not-pass";
    process.env.OPENAI_API_KEY = "must-not-pass";
    const manager = new McpManager(async () => true);
    managers.push(manager);
    const tools = await manager.startServer({
      pluginId: "plugin-env",
      name: "fixture",
      command: process.execPath,
      args: [serverPath, "--env-probe"],
      env: { FIXTURE_ALLOWED: "visible" }
    });
    const probe = tools.find((tool) => tool.name === "env_probe")!;
    const result = await manager.callTool(probe.qualifiedId, {});
    const env = JSON.parse(result.content[0].text ?? "{}") as Record<string, string | null>;
    expect(env.FIXTURE_ALLOWED).toBe("visible");
    expect(env.CLOUD_REFRESH_TOKEN).toBeNull();
    expect(env.MYAGENT_CLOUD_GATEWAY_KEY).toBeNull();
    expect(env.OPENAI_API_KEY).toBeNull();
    delete process.env.CLOUD_REFRESH_TOKEN;
    delete process.env.MYAGENT_CLOUD_GATEWAY_KEY;
    delete process.env.OPENAI_API_KEY;
  }, 30_000);

  it("调用超时与崩溃产生结构化错误；崩溃回调立即移除工具", async () => {
    const crashed: string[] = [];
    const manager = new McpManager(async () => true, undefined, (id) => crashed.push(id));
    managers.push(manager);
    const hanging = await manager.startServer({
      pluginId: "plugin-hang",
      name: "fixture",
      command: process.execPath,
      args: [serverPath, "--hang"]
    });
    await expect(manager.callTool(hanging[0].qualifiedId, {}, { timeoutMs: 150 })).rejects.toThrow(/超时/);

    const crashing = await manager.startServer({
      pluginId: "plugin-crash",
      name: "fixture",
      command: process.execPath,
      args: [serverPath, "--crash"]
    });
    await manager.callTool(crashing[0].qualifiedId, {});
    await vi.waitFor(() => expect(manager.status("plugin-crash")?.status).toBe("error"));
    expect(manager.listTools("plugin-crash")).toHaveLength(0);
    expect(crashed).toContain("plugin-crash");
    expect(manager.status("plugin-crash")?.lastError).toContain("退出");
  }, 30_000);

  it("审批 scope：once 每次询问，session 绑定任务与参数，plugin-version 随版本失效", async () => {
    const approve = vi.fn(async (): Promise<{ approved: boolean; scope?: "once" | "session" | "plugin-version" }> => ({
      approved: true,
      scope: "session"
    }));
    const manager = new McpManager(approve);
    managers.push(manager);
    const tools = await manager.startServer({
      pluginId: "plugin-scope",
      name: "fixture",
      command: process.execPath,
      args: [serverPath],
      pluginVersion: "fp-1"
    });
    const echo = tools[0].qualifiedId;
    await manager.callTool(echo, { text: "same" }, { taskId: "task-a" });
    await manager.callTool(echo, { text: "same" }, { taskId: "task-a" });
    expect(approve).toHaveBeenCalledTimes(1);

    await manager.callTool(echo, { text: "same" }, { taskId: "task-b" });
    expect(approve).toHaveBeenCalledTimes(2);
    await manager.callTool(echo, { text: "different" }, { taskId: "task-a" });
    expect(approve).toHaveBeenCalledTimes(3);

    approve.mockImplementation(async () => ({ approved: true, scope: "plugin-version" as const }));
    await manager.callTool(echo, { text: "versioned" }, { taskId: "task-a" });
    await manager.callTool(echo, { text: "versioned" }, { taskId: "task-b" });
    expect(approve).toHaveBeenCalledTimes(4);

    await manager.startServer({
      pluginId: "plugin-scope",
      name: "fixture",
      command: process.execPath,
      args: [serverPath],
      pluginVersion: "fp-2"
    });
    await manager.callTool(echo, { text: "versioned" }, { taskId: "task-b" });
    expect(approve).toHaveBeenCalledTimes(5);
  }, 30_000);

  it("重复工具名和非法响应只让该 Server 进入 error，其他 Server 不受影响", async () => {
    const manager = new McpManager(async () => true);
    managers.push(manager);
    await expect(manager.startServer({
      pluginId: "plugin-dup",
      name: "fixture",
      command: process.execPath,
      args: [serverPath, "--duplicate"]
    })).rejects.toThrow(/冲突/);
    expect(manager.status("plugin-dup")?.status).toBe("error");

    await expect(manager.startServer({
      pluginId: "plugin-bad-json",
      name: "fixture",
      command: process.execPath,
      args: [serverPath, "--malformed"]
    })).rejects.toThrow(/协议错误/);
    expect(manager.status("plugin-bad-json")?.status).toBe("error");

    const healthy = await manager.startServer({
      pluginId: "plugin-healthy",
      name: "fixture",
      command: process.execPath,
      args: [serverPath]
    });
    expect(healthy).toHaveLength(2);
    expect(manager.status("plugin-healthy")?.status).toBe("running");
  }, 30_000);
});
