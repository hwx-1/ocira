import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PLUGIN_MANIFEST_SCHEMA_VERSION, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { PluginProcessRegistry } from "./process-registry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, "fixtures/general-plugin.mjs");
const registries: PluginProcessRegistry[] = [];
const tempDirs: string[] = [];

function record(overrides: Partial<PluginRecordView> = {}): PluginRecordView {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-general-plugin-"));
  tempDirs.push(directory);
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
    const started = await registry.start(current, { nodePermissionArgs: [] });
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
    await registry.start(denied, { nodePermissionArgs: [] });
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
    await registry.start(allowed, { nodePermissionArgs: [] });
    await expect(registry.get(allowed.id)!.host.call("test.read", { path: "/tmp/secret" })).rejects.toThrow(/拒绝|UNAUTHORIZED/);
  }, 30_000);
});
