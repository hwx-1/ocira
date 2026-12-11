import { describe, expect, it } from "vitest";
import { PLUGIN_MANIFEST_SCHEMA_VERSION, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { buildPluginDiagnosticsExport } from "./diagnostics.js";

function record(overrides: Partial<PluginRecordView> = {}): PluginRecordView {
  return {
    id: "fault-plugin",
    manifestId: "fault-plugin",
    name: "fault-plugin",
    version: "1.0.0",
    description: "",
    kinds: ["tool"],
    provides: ["tools"],
    runtime: "node-child",
    source: { kind: "explicit-path", sourceKey: "/tmp/fault", root: "/tmp/fault" },
    status: "error",
    enabled: true,
    trusted: true,
    priority: 0,
    pinnedSkills: [],
    fingerprint: "fp",
    manifest: {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id: "fault-plugin",
      name: "fault-plugin",
      version: "1.0.0",
      description: "",
      kinds: ["tool"],
      provides: ["tools"],
      runtime: "node-child",
      entry: "index.mjs",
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
    runtimeState: { status: "error", toolCount: 0, restartCount: 0 },
    updatedAt: 1,
    ...overrides
  };
}

describe("插件故障分类与建议", () => {
  it("扫描/信任/权限/兼容/IPC/MCP/Provider/运行时均有插件 ID、阶段、摘要和建议", () => {
    const cases: Array<{ name: string; input: PluginRecordView; stage: string; canRestart: boolean }> = [
      {
        name: "scan",
        input: record({
          diagnostics: [{
            id: "d-scan", code: "SCAN_FAILED", severity: "error", message: "无法读取来源目录", at: 1
          }]
        }),
        stage: "scan",
        canRestart: true
      },
      {
        name: "trust",
        input: record({
          source: { kind: "project-agents", sourceKey: "/tmp/p", root: "/tmp/p" },
          projectPath: "/tmp/p",
          trusted: false
        }),
        stage: "trust",
        canRestart: true
      },
      {
        name: "permission",
        input: record({
          diagnostics: [{
            id: "d-perm", code: "PERMISSIONS_CHANGED", severity: "warning", message: "权限已变化", at: 1
          }]
        }),
        stage: "permission",
        canRestart: true
      },
      {
        name: "compatibility",
        input: record({
          kinds: ["dsh-plugin"],
          runtime: "dsh-child",
          compatibility: {
            status: "incompatible",
            reason: "缺少服务 private.sessions",
            supportedServices: [],
            missingServices: ["private.sessions"],
            unsupportedApis: ["sessions.read"]
          }
        }),
        stage: "compatibility",
        canRestart: true
      },
      {
        name: "ipc",
        input: record({ runtimeState: { status: "error", toolCount: 0, restartCount: 0, lastError: "IPC_TIMEOUT: 请求 5s 未响应" } }),
        stage: "ipc",
        canRestart: true
      },
      {
        name: "mcp",
        input: record({
          kinds: ["mcp-server"],
          runtime: "mcp-stdio",
          runtimeState: { status: "error", toolCount: 0, restartCount: 0, lastError: "spawn /missing/mcp ENOENT" }
        }),
        stage: "mcp",
        canRestart: true
      },
      {
        name: "provider",
        input: record({
          kinds: ["model-provider"],
          runtime: "node-child",
          runtimeState: { status: "error", toolCount: 0, restartCount: 0, lastError: "401 invalid api key" }
        }),
        stage: "provider",
        canRestart: true
      },
      {
        name: "runtime",
        input: record({
          kinds: ["skill"],
          runtime: "declarative",
          diagnostics: [{ id: "d-rt", code: "SKILL_INVALID", severity: "error", message: "SKILL.md 无法解析", at: 1 }]
        }),
        stage: "runtime",
        canRestart: false
      }
    ];

    const result = buildPluginDiagnosticsExport({
      plugins: cases.map((item) => item.input),
      audits: [],
      kernel: { taskExecution: "v2", effective: "v2", dagExtension: true, dispatchedTasks: 3 }
    });
    expect(result.kernel).toEqual({
      taskExecution: "v2",
      effective: "v2",
      dagExtension: true,
      dispatchedTasks: 3
    });
    expect(result.failures).toHaveLength(cases.length);
    for (const [index, item] of cases.entries()) {
      const failure = result.failures[index];
      expect(failure.pluginId).toBe(item.input.id);
      expect(failure.stage, item.name).toBe(item.stage);
      expect(failure.code.length, item.name).toBeGreaterThan(0);
      expect(failure.summary.length, item.name).toBeGreaterThan(0);
      expect(failure.suggestion.length, item.name).toBeGreaterThan(0);
      expect(failure.canDisable, item.name).toBe(true);
      expect(failure.canRestart, item.name).toBe(item.canRestart);
    }
  });
});
