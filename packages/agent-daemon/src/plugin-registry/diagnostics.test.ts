import { describe, expect, it } from "vitest";
import { PLUGIN_MANIFEST_SCHEMA_VERSION, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { buildPluginDiagnosticsExport } from "./diagnostics.js";

function record(): PluginRecordView {
  return {
    id: "plugin-secret",
    manifestId: "secret-fixture",
    name: "secret-fixture",
    version: "1.0.0",
    description: "manifest description must not be exported",
    kinds: ["mcp-server"],
    provides: ["tools"],
    runtime: "mcp-stdio",
    source: { kind: "explicit-path", sourceKey: "/tmp/plugin", root: "/tmp/plugin" },
    status: "error",
    enabled: true,
    trusted: true,
    priority: 0,
    pinnedSkills: [],
    fingerprint: "fp-secret",
    manifest: {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id: "secret-fixture",
      name: "secret-fixture",
      version: "1.0.0",
      description: "contains sk-manifest-secret-value",
      kinds: ["mcp-server"],
      provides: ["tools"],
      runtime: "mcp-stdio",
      entry: "server.mjs",
      inject: [],
      depends: [],
      apiVersion: "1.0.0",
      permissions: [],
      platforms: [],
      inferred: false,
      metadata: {
        apiKey: "sk-manifest-secret-value",
        env: { OPENAI_API_KEY: "sk-env-secret-value" },
        mcpServer: { command: "node", env: { TOKEN: "super-secret-token-value" } }
      }
    },
    compatibility: { status: "supported", supportedServices: [], missingServices: [], unsupportedApis: [] },
    permissions: [{
      permission: "env.read",
      decision: "allow",
      scope: "plugin-version",
      envKeys: ["OPENAI_API_KEY"],
      manifestFingerprint: "fp-secret"
    }],
    diagnostics: [],
    runtimeState: {
      status: "error",
      toolCount: 0,
      restartCount: 0,
      lastError: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz1234567890 failed; sk-runtime-secret-123456"
    },
    updatedAt: 1
  };
}

describe("插件诊断导出", () => {
  it("不导出 manifest/env/工具参数中的秘密，保留定位信息并限制审计数量", () => {
    const secret = "sk-audit-secret-123456789";
    const result = buildPluginDiagnosticsExport({
      plugins: [record()],
      audits: [{
        id: 1,
        at: 1,
        pluginId: "plugin-secret",
        action: "tool_called",
        decision: "denied",
        summary: `refreshToken=${secret}`,
        metadata: { apiKey: secret, args: { path: "/tmp/a" }, nested: { token: secret } }
      }],
      now: 123
    });
    const text = JSON.stringify(result);
    expect(text).toContain("plugin-secret");
    expect(text).toContain("fp-secret");
    expect(text).toContain("OPENAI_API_KEY");
    expect(text).toContain("/tmp/plugin");
    expect(text).not.toContain("sk-manifest-secret-value");
    expect(text).not.toContain("sk-env-secret-value");
    expect(text).not.toContain("super-secret-token-value");
    expect(text).not.toContain("sk-runtime-secret-123456");
    expect(text).not.toContain(secret);
    expect(text).not.toContain("manifest description must not be exported");
    expect(result.schemaVersion).toBe(1);
    expect(result.exportedAt).toBe(123);
    expect(result.failures[0]).toMatchObject({
      pluginId: "plugin-secret",
      stage: "mcp",
      code: "RUNTIME_ERROR",
      canRestart: true,
      canDisable: true,
      suggestion: expect.stringContaining("command/args/cwd")
    });
    expect(JSON.stringify(result.failures)).not.toContain("sk-runtime-secret-123456");
  });
});
