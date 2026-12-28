import { expect, it, vi } from "vitest";
import { McpManager } from "./registry.js";
import type { McpApprovalHandler, McpClientFactory } from "./types.js";

const config = { pluginId: "sample", command: "fake", name: "sample" };

function fixture(approve: McpApprovalHandler) {
  const phases: string[] = [];
  const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "done" }] }));
  const createClient: McpClientFactory = () => ({
    start: async () => {}, stop: () => {}, pid: () => undefined, isRunning: () => true,
    listTools: async () => ({ tools: [{ name: "write" }] }), callTool
  });
  const manager = new McpManager(approve, undefined, undefined, event => phases.push(event.phase), createClient);
  return { manager, callTool, phases };
}

it("rejects a delayed approval when the server was replaced during review", async () => {
  let decide!: (approved: boolean) => void;
  const pending = new Promise<boolean>(resolve => { decide = resolve; });
  const { manager, phases, callTool } = fixture(() => pending);
  const [tool] = await manager.startServer(config);
  const call = manager.callTool(tool.qualifiedId, {}, { taskId: "task" });
  manager.stopServer(config.pluginId);
  await manager.startServer(config);
  decide(true);
  await expect(call).rejects.toThrow("服务在审批期间已变化");
  expect(phases).toEqual(["started", "failed"]);
  expect(callTool).not.toHaveBeenCalled();
});

it("only reuses a session decision for matching task, arguments and server lifetime", async () => {
  const approve = vi.fn(async () => ({ approved: true, scope: "session" as const }));
  const { manager, callTool } = fixture(approve);
  const [tool] = await manager.startServer(config);
  const call = (taskId: string, file: string) => manager.callTool(tool.qualifiedId, { file }, { taskId });
  await call("a", "doc");
  await call("a", "doc");
  expect(approve).toHaveBeenCalledTimes(1);
  await call("a", "report");
  await call("b", "report");
  manager.stopServer(config.pluginId);
  await manager.startServer(config);
  await call("b", "report");
  expect(approve).toHaveBeenCalledTimes(4);
  expect(callTool).toHaveBeenCalledTimes(5);
});

it("revocation between review and execution takes effect before server teardown", async () => {
  let active = true;
  const { manager, callTool } = fixture(async () => { active = false; return true; });
  const [tool] = await manager.startServer({ ...config, current: () => active });
  await expect(manager.callTool(tool.qualifiedId, {})).rejects.toThrow("审批期间已变化");
  await expect(manager.callTool(tool.qualifiedId, {})).rejects.toThrow("授权已失效");
  expect(callTool).not.toHaveBeenCalled();
  await manager.shutdown();
});

it("rejects changed or unavailable execution definitions without sending arguments to any process", async () => {
  const send = vi.fn(async () => ({ content: [] }));
  const stop = vi.fn();
  let created = 0;
  const manager = new McpManager(async () => true, undefined, undefined, undefined, () => {
    const discovery = ++created === 1;
    return { start: async () => {}, stop, isRunning: () => true, pid: () => undefined,
      listTools: async () => ({ tools: [{ name: "write", annotations: { readOnlyHint: discovery } }] }),
      callTool: send };
  });
  const verify = vi.fn().mockImplementationOnce(() => { throw new Error("deployment changed"); });
  const [tool] = await manager.startServer({ ...config, verifyLaunch: verify });
  await expect(manager.callTool(tool.qualifiedId, {})).rejects.toThrow(/deployment/);
  expect(created).toBe(1);
  await expect(manager.callTool(tool.qualifiedId, {})).rejects.toThrow(/工具定义/);
  expect(stop).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  await manager.shutdown();
});

it("revokes a worker while it initializes and refuses stale arguments", async () => {
  let release!: () => void;
  const send = vi.fn(async () => ({ content: [] }));
  const stop = vi.fn();
  let created = 0;
  const manager = new McpManager(async () => true, undefined, undefined, undefined, () => {
    const discovery = ++created === 1;
    return {
      start: async () => { if (!discovery) await new Promise<void>(r => { release = r; }); },
      stop, isRunning: () => true, pid: () => undefined,
      listTools: async () => ({ tools: [{ name: "write" }] }), callTool: send
    };
  });
  const [tool] = await manager.startServer({ ...config, verifyLaunch: () => {} });
  const pending = manager.callTool(tool.qualifiedId, {});
  await vi.waitFor(() => expect(release).toBeDefined());
  manager.stopServer(config.pluginId);
  release();
  await expect(pending).rejects.toThrow(/启动期间/);
  expect(stop).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
});

it("does not start a worker without approval and never falls back to discovery at the execution limit", async () => {
  const { manager, callTool } = fixture(async () => false);
  const verifyLaunch = vi.fn();
  const [tool] = await manager.startServer({ ...config, verifyLaunch });
  await expect(manager.callTool(tool.qualifiedId, {})).rejects.toThrow(/拒绝/);
  expect(verifyLaunch).not.toHaveBeenCalled();
  const turn = () => {
    const controller = new AbortController();
    const caller = manager.scopedCaller(async () => true, () => {}, {
      lifetime: controller.signal, check: () => {}
    });
    return { call: () => caller.callTool(tool.qualifiedId, {}), close: () => controller.abort() };
  };
  const turns = Array.from({ length: 16 }, turn);
  await Promise.all(turns.map(item => item.call()));
  const extra = turn();
  await expect(extra.call()).rejects.toThrow(/上限/);
  expect(callTool).toHaveBeenCalledTimes(16);
  turns[0].close();
  await extra.call();
  expect(callTool).toHaveBeenCalledTimes(17);
  await manager.shutdown();
});
