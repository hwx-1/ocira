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
    recordToolCall: vi.fn()
  }
}));
vi.mock("../skills/catalog.js", () => ({
  listEnabledSkills: () => [],
  buildPinnedSkillContext: () => ({ text: "", skipped: [] }),
  buildSkillIndex: () => "",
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
      entry,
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
  // 纯 JS fixture 不需要 tsx；测试只关闭 OS 权限参数，CapabilityBroker 仍默认拒绝。
  const originalStart = manager.processes.start.bind(manager.processes);
  vi.spyOn(manager.processes, "start").mockImplementation(async (current) =>
    originalStart(current, { nodePermissionArgs: [] })
  );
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
});
