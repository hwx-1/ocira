import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLUGIN_MANIFEST_SCHEMA_VERSION, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";

const state = vi.hoisted(() => ({ records: [] as PluginRecordView[] }));

vi.mock("../db/sqlite.js", () => ({
  daemonDb: {
    pluginRegistry: {
      list: () => state.records,
      get: (id: string) => state.records.find((record) => record.id === id),
      audit: vi.fn()
    },
    getTask: () => ({ workspacePath: "/other-project" }),
    recordToolCall: vi.fn()
  }
}));
vi.mock("../skills/catalog.js", () => ({
  listEnabledSkills: () => [],
  buildSkillSources: () => [],
  visibleSkillRecord: () => false,
  skillPage: vi.fn(),
  readSkill: vi.fn(),
  readSkillResource: vi.fn()
}));
vi.mock("../mcp/registry.js", () => ({ McpManager: class {
  public serverIds() { return []; }
  public stopServer() {}
  public async shutdown() {}
} }));
vi.mock("../model-provider-runtime/global.js", () => ({ providerRegistry: { list: () => [] } }));
vi.mock("../dsh/runtime.js", () => ({ dshRuntime: { runningIds: () => [], stop: vi.fn(), shutdown: vi.fn() } }));

import { PluginRuntimeManager } from "./manager.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, "fixtures/general-plugin.mjs");
const directories: string[] = [];
let manager: PluginRuntimeManager;

function record(enabled = true): PluginRecordView {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-manager-process-"));
  directories.push(root);
  fs.mkdirSync(path.join(root, "dist"));
  fs.copyFileSync(entry, path.join(root, "dist", "general-plugin.mjs"));
  return {
    id: "plugin-general-1",
    manifestId: "general-fixture",
    name: "general-fixture",
    version: "1.0.0",
    description: "",
    kinds: ["tool"],
    provides: ["tools"],
    runtime: "node-child",
    source: { kind: "explicit-path", sourceKey: root, root },
    status: enabled ? "enabled" : "disabled",
    enabled,
    trusted: true,
    priority: 0,
    pinnedSkills: [],
    fingerprint: "fp-manager-1",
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
    updatedAt: 1
  };
}

beforeEach(() => {
  state.records = [record()];
  manager = new PluginRuntimeManager();
});

afterEach(async () => {
  await manager.shutdown();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe("PluginRuntimeManager 通用进程对账", () => {
  it("启动并注册动态工具；重复 sync 不重启；停用后进程和工具消失", async () => {
    const first = await manager.sync();
    expect(first.errors).toEqual([]);
    expect(manager.processes.get(state.records[0].id)).toBeDefined();
    expect(manager.dynamicTools.list().map((tool) => tool.id)).toContain(`plugin:${state.records[0].id}:echo`);
    const pid = manager.processes.get(state.records[0].id)?.host.snapshot().pid;

    await manager.sync();
    expect(manager.processes.get(state.records[0].id)?.host.snapshot().pid).toBe(pid);

    state.records = [{ ...state.records[0], enabled: false, status: "disabled" }];
    const stopped = await manager.sync();
    expect(stopped.errors).toEqual([]);
    expect(manager.processes.get(state.records[0].id)).toBeUndefined();
    expect(manager.dynamicTools.list().some((tool) => tool.pluginId === state.records[0].id)).toBe(false);
    expect(manager.decorate(state.records[0]).runtimeState?.status).toBe("disabled");
  }, 30_000);
  it("真实多段来源 ID 可调用，撤销后旧模型工具引用失效", async () => {
    const item = { ...state.records[0], id: "explicit-path:code:42b02677" };
    state.records = [item];
    await Promise.all([manager.sync(), manager.sync()]);
    const [tool] = manager.dynamicTools.list();
    expect(tool.id.split(":")).toHaveLength(3);
    expect(manager.decorate(item).runtimeState).toMatchObject({ status: "running", toolCount: 1, toolIds: [tool.id] });
    const [core] = Object.values(manager.dynamicCoreTools("task-12", [tool.id]));
    const invoke = () => core.execute!({ text: "hello" }, { toolCallId: "call", messages: [] });
    expect(await invoke()).toMatchObject({ content: [{ text: "hello" }], taskId: "task-12" });
    state.records = [];
    await manager.sync();
    await expect(invoke()).rejects.toThrow(/已变化/);
  });

  it("重复的工具声明整批失败，重试不会伪装为已运行", async () => {
    const item = state.records[0];
    const invalid = path.join(item.source.root!, "invalid.mjs");
    fs.writeFileSync(invalid, fs.readFileSync(entry, "utf8").replace("tools: [{", 'tools: [{ name: "echo" }, {'));
    item.manifest.entry = invalid;
    for (let i = 0; i < 2; i++) {
      expect((await manager.sync()).errors).toHaveLength(1);
      expect(manager.decorate(item).runtimeState).toMatchObject({ status: "error", toolCount: 0 });
      expect(manager.processes.list()).toHaveLength(0);
      expect(manager.dynamicTools.list()).toHaveLength(0);
    }
  });
  it("运行中重新发布工具失败保留上一批，成功时同步更新目录", async () => {
    await manager.sync();
    const current = state.records[0];
    const { host } = manager.processes.get(current.id)!;
    const before = manager.dynamicTools.list()[0];
    await expect(host.call("test.register", { tools: [{ name: "dup" }, { name: "dup" }] })).rejects.toThrow();
    expect(manager.dynamicTools.list()[0]).toBe(before);
    await host.call("test.register", { tools: [{ name: "echo", description: "updated" }] });
    expect(manager.dynamicTools.list()[0].description).toBe("updated");
    expect(manager.decorate(current).runtimeState?.toolCount).toBe(1);
  });
});

it("项目插件在发现与执行时都检查任务实际所属的工作区", async () => {
  const current = state.records[0];
  current.projectPath = "/only-this-project";
  await manager.sync();
  const [tool] = manager.dynamicTools.list();
  expect(manager.dynamicCoreTools("task", [tool.id], {}, "/other-project")).toEqual({});
  const [exposed] = Object.values(manager.dynamicCoreTools("task", [tool.id], {}, current.projectPath));
  expect(exposed).toBeDefined();
  await expect(exposed.execute!({ text: "hello" }, { messages: [], toolCallId: "id" })).rejects.toThrow(/工作区/);
});
