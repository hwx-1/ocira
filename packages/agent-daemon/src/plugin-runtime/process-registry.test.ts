import { McpManager } from "../mcp/registry.js";
import { mcpDynamicTool } from "../mcp/dynamic-tool.js";
import { DynamicToolRegistry } from "../tools/dynamic-registry.js";
import Database from "better-sqlite3";
import { z } from "zod";
import { PluginTaskCapabilities, type PluginPermission } from "@myagent/protocol-sdk/plugin-kernel";
import { PluginRegistryStore } from "../plugin-registry/store.js";
import { delegatedComputerUse, HostCapabilities } from "./host-capabilities.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PLUGIN_MANIFEST_SCHEMA_VERSION, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { PluginProcessRegistry } from "./process-registry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, "fixtures/general-plugin.mjs");
const registries: PluginProcessRegistry[] = [];
const tempDirs: string[] = [];

function record(overrides: Partial<PluginRecordView> = {}): PluginRecordView {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-general-plugin-"));
  tempDirs.push(directory);
  fs.mkdirSync(path.join(directory, "dist"));
  fs.copyFileSync(entry, path.join(directory, "dist", "general-plugin.mjs"));
  return {
    id: "plugin-general-1",
    manifestId: "general-fixture",
    name: "general-fixture",
    version: "1.0.0",
    description: "",
    kinds: ["tool"],
    provides: ["tools"],
    runtime: "node-child",
    source: { kind: "explicit-path", sourceKey: directory, root: directory },
    status: "enabled",
    enabled: true,
    trusted: true,
    priority: 0,
    pinnedSkills: [],
    fingerprint: "fp-1",
    manifest: {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id: "general-fixture",
      name: "general-fixture",
      version: "1.0.0",
      description: "",
      kinds: ["tool"],
      provides: ["tools"],
      runtime: "node-child",
      entry: "dist/general-plugin.mjs",
      inject: [],
      depends: [],
      apiVersion: "1.0.0",
      permissions: [],
      platforms: [],
      inferred: false,
      metadata: {}
    },
    compatibility: { status: "supported", supportedServices: [], missingServices: [], unsupportedApis: [] },
    permissions: [],
    diagnostics: [],
    updatedAt: 1,
    ...overrides
  };
}

afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.shutdown()));
  for (const directory of tempDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe("通用 node-child 插件运行时", () => {
  it("启动、发现并调用工具，停止后进程与登记移除；重复 sync 由 manager 避免重启", async () => {
    const registry = new PluginProcessRegistry();
    registries.push(registry);
    const current = record();
    registry.records = { get: () => current };
    const started = await registry.start(current);
    expect(started.tools.map((tool) => tool.name)).toEqual(["echo"]);
    const result = await registry.callTool(current.id, "echo", { text: "hello" }, "task-1") as {
      content: Array<{ text: string }>; taskId: string;
    };
    expect(result.content[0].text).toBe("hello");
    expect(result.taskId).toBe("task-1");
    expect(started.host.snapshot().pid).toBeGreaterThan(0);

    await registry.stop(current.id);
    expect(registry.get(current.id)).toBeUndefined();
    expect(started.host.snapshot().running).toBe(false);
    await expect(registry.callTool(current.id, "echo", {})).rejects.toThrow(/未运行/);
  }, 30_000);

  it("未声明文件权限时 capability 默认拒绝；授权指纹变化后旧 plugin-version grant 失效", async () => {
    const registry = new PluginProcessRegistry();
    registries.push(registry);
    const denied = record();
    registry.records = { get: () => denied };
    await registry.start(denied);
    await expect(registry.get(denied.id)!.host.call("test.read", { path: "/tmp/secret" })).rejects.toThrow(/未声明|UNAUTHORIZED/);
    await registry.stop(denied.id);

    const allowed = record({
      fingerprint: "fp-2",
      permissions: [{
        permission: "file.read",
        decision: "allow",
        scope: "plugin-version",
        manifestFingerprint: "fp-old",
        paths: ["/tmp"]
      }],
      manifest: {
        ...record().manifest,
        permissions: [{ permission: "file.read", paths: ["/tmp"] }]
      }
    });
    registry.records = { get: () => allowed };
    await registry.start(allowed);
    await expect(registry.get(allowed.id)!.host.call("test.read", { path: "/tmp/secret" })).rejects.toThrow(/拒绝|UNAUTHORIZED/);
  }, 30_000);
  it("真实 IPC 只剥离一次 capability 前缀并按登记指纹和收窄目录授权", async () => {
    const registry = new PluginProcessRegistry();
    registries.push(registry);
    const plugin = record();
    const root = plugin.source.root!;
    const permitted = path.join(root, "visible");
    fs.mkdirSync(permitted);
    fs.writeFileSync(path.join(permitted, "ok.txt"), "broker-ok");
    fs.writeFileSync(path.join(root, "other.txt"), "hidden");
    plugin.manifest.permissions = [{ permission: "file.read", paths: [root] }];
    plugin.permissions = [{ permission: "file.read", paths: [permitted], decision: "allow",
      scope: "plugin-version", manifestFingerprint: plugin.fingerprint }];
    registry.records = { get: () => plugin };
    const { host } = await registry.start(plugin);
    await expect(host.call("test.read", { path: "ok.txt" })).resolves.toMatchObject({ content: "broker-ok" });
    await expect(host.call("test.read", { path: path.join(root, "other.txt") })).rejects.toThrow(/PATH_ESCAPE/);
    plugin.enabled = false;
    await expect(host.call("test.read", { path: "ok.txt" })).rejects.toThrow(/UNAUTHORIZED/);
  });
});

describe("任务能力 IPC", () => {
  function setup() {
    const registry = new PluginProcessRegistry();
    registries.push(registry);
    const current = record();
    const db = new Database(":memory:");
    const storage = new PluginRegistryStore(db);
    current.manifest.permissions = Object.keys(PluginTaskCapabilities).map(method =>
      ({ permission: (method === "panel.rpc" ? "ui.panel" : method) as PluginPermission }));
    current.permissions = current.manifest.permissions.map(({ permission }) =>
      ({ permission, decision: "allow", scope: "plugin-version", manifestFingerprint: current.fingerprint }));
    storage.upsertScanned([current]);
    const task = { title: "Test", status: "running" as const, workspacePath: "/project", round: 2, untrustedEvent: 0, archivedAt: null };
    const note = vi.fn(), notify = vi.fn(), generate = vi.fn(async () => "model-text");
    registry.records = { get: () => current };
    registry.capabilities = new HostCapabilities({
      storage, getTask: id => ({ ...task, id }), note, notify, generate,
      panel: async (pluginId, method) => ({ pluginId, method })
    });
    const approve = vi.fn(async () => true);
    registry.approvalHandler = approve;
    const execute = vi.fn(async (input: unknown) => input);
    const tools = {
      fs_writeFile: { parameters: z.object({ filePath: z.string(), newContent: z.string() }), execute },
      mcp_demo_echo: { parameters: z.object({ text: z.string() }), execute },
      computer_apps: { parameters: z.object({}), execute }
    };
    const call = (method: string, input: unknown = {}, taskId = "task", token?: string, abortSignal?: AbortSignal) =>
      registry.callTool(current.id, "host", { method, input, token }, taskId, { round: 2, getTools: () => tools, abortSignal });
    return { registry, current, db, storage, task, note, notify, generate, approve, execute, call };
  }

  it("真实进程只可在自己的调用中读写，结束后不能重放，取消或旧轮次无法继续", async () => {
    const { registry, current, db, task, note, approve, call } = setup();
    try {
      await registry.start(current);
      expect(await Promise.all(["a", "b"].map(id => call("task.read", {}, id)))).toMatchObject([{ id: "a" }, { id: "b" }]);
      const token = await call("token") as string;
      expect(token).toBeTruthy();
      await expect(call("task.read", {}, "b", token)).rejects.toThrow(/关联标识/);
      await expect(call("task.write", { note: "test", taskId: "other" })).rejects.toThrow();
      expect(note).not.toHaveBeenCalled();
      await call("task.write", { note: "progress" });
      expect(note).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task" }), current.id, "progress");
      const controller = new AbortController();
      let resume!: (value: boolean) => void;
      registry.approvalHandler = async request => {
        expect(request.taskId).toBe("original");
        return new Promise(resolve => { resume = resolve; });
      };
      const pending = call("model.invoke", { prompt: "Hello" }, "original", undefined, controller.signal);
      await vi.waitFor(() => expect(resume).toBeTypeOf("function"));
      controller.abort();
      await expect(pending).rejects.toThrow();
      resume(true);
      registry.approvalHandler = approve;
      task.round++;
      await expect(call("task.read")).rejects.toThrow(/失效/);
      expect(registry.get(current.id)?.calls.size).toBe(0);
    } finally { db.close(); }
  });

  it("会话与持久数据分别按任务与项目隔离，停止、升级、删除按生命周期清理", async () => {
    const { registry, current, db, storage, task, call } = setup();
    try {
      await registry.start(current);
      for (const kind of ["session", "memory"]) {
        await call(kind + ".write", { key: "k", value: kind });
        expect(await call(kind + ".read", { key: "k" })).toEqual({ value: kind });
      }
      expect(await call("session.read", { key: "k" }, "other")).toEqual({ value: null });
      task.workspacePath = "/other";
      expect(await call("memory.read", { key: "k" })).toEqual({ value: null });
      task.workspacePath = "/project";
      await registry.stop(current.id);
      await registry.start(current);
      expect(await call("session.read", { key: "k" })).toEqual({ value: null });
      expect(await call("memory.read", { key: "k" })).toEqual({ value: "memory" });
      storage.upsertScanned([{ ...current, fingerprint: "new" }]);
      expect(storage.readValue(current.id, "/project", "k")).toBeNull();
      storage.writeValue(current.id, "/project", "k", "new");
      storage.remove(current.id);
      expect(storage.readValue(current.id, "/project", "k")).toBeNull();
    } finally { db.close(); }
  });

  it("通过动态工具、普通插件进程和独立 MCP 进程委托调用，审批沿用宿主任务", async () => {
    const { registry, current, db } = setup();
    const approve = vi.fn(async () => true);
    const mcp = new McpManager(approve);
    try {
      const [echo] = await mcp.startServer({
        pluginId: "mcp-peer", name: "peer", command: process.execPath,
        args: [path.join(here, "../mcp/fixtures/server.mjs")]
      });
      const remotes = new DynamicToolRegistry();
      remotes.register(mcpDynamicTool(mcp, echo));
      const delegated = remotes.toCoreTools("task", undefined, { round: 2 });
      await registry.start(current);
      const tools = new DynamicToolRegistry();
      tools.register({
        name: "host", id: "plugin:fixture:host", description: "fixture",
        pluginId: current.id, source: "plugin", inputSchema: z.object({}),
        execute: (args, context) => registry.callTool(current.id, "host", args, context.taskId, context)
      });
      const [host] = Object.values(tools.toCoreTools("task", undefined, { round: 2 }, () => delegated));
      const run = () => host.execute!({
        method: "remote.invoke", input: { tool: echo.modelFunctionName, args: { text: "中文回传" } }
      }, { toolCallId: "outer", messages: [] });
      expect(JSON.stringify(await run())).toContain("中文回传");
      expect(approve).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task", round: 2, toolName: "echo" }));
      delete delegated[echo.modelFunctionName];
      await expect(run()).rejects.toThrow(/没有此工具/);
      expect(approve).toHaveBeenCalledTimes(1);
    } finally {
      await mcp.shutdown();
      db.close();
    }
  });

  it("模型逐次审批；面板、通知、工作树、远端、桌面调用受任务清单与参数约束", async () => {
    const { registry, current, db, notify, generate, approve, execute, call } = setup();
    try {
      await registry.start(current);
      approve.mockResolvedValueOnce(false);
      await expect(call("model.invoke", { prompt: "first" })).rejects.toThrow(/拒绝/);
      expect(await call("model.invoke", { prompt: "second" })).toEqual({ text: "model-text" });
      expect(approve).toHaveBeenCalledTimes(2);
      expect(generate).toHaveBeenCalledTimes(1);
      await call("notification.send", { message: "test" });
      expect(notify).toHaveBeenCalledWith("task", current.id, "test");
      expect(await call("panel.rpc", { method: "plugin.ping" })).toEqual({ pluginId: current.id, method: "plugin.ping" });
      await expect(call("worktree.write", { path: "../other", content: "bad" })).rejects.toThrow(/PATH_ESCAPE/);
      await expect(call("computer.use", { tool: "mcp_demo_echo" })).rejects.toThrow(/工具名/);
      await expect(call("remote.invoke", { tool: "mcp_hidden" })).rejects.toThrow(/没有此工具/);
      await expect(call("remote.invoke", { tool: "mcp_demo_echo", args: { text: 1 } })).rejects.toThrow();
      expect(execute).not.toHaveBeenCalled();
      expect(await call("worktree.write", { path: "a", content: "ok" })).toMatchObject({ filePath: "a", newContent: "ok" });
      expect(await call("remote.invoke", { tool: "mcp_demo_echo", args: { text: "ok" } })).toEqual({ text: "ok" });
      execute.mockImplementationOnce(async input => {
        await Promise.resolve();
        expect(delegatedComputerUse.getStore()).toBe(true);
        return input;
      });
      expect(await call("computer.use", { tool: "computer_apps" })).toEqual({});
      expect(delegatedComputerUse.getStore()).toBeUndefined();
      expect(execute).toHaveBeenCalledTimes(3);
    } finally { db.close(); }
  });
});
