import { describe, expect, it, vi } from "vitest";
import { PLUGIN_MANIFEST_SCHEMA_VERSION, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { PluginPanelBridge } from "./bridge.js";

const source = { window: true };

function plugin(): PluginRecordView {
  return {
    id: "plugin-a",
    manifestId: "panel",
    name: "Panel",
    version: "1.0.0",
    description: "test",
    kinds: ["ui-panel"],
    provides: ["ui", "panel"],
    runtime: "declarative",
    source: { kind: "user-agents", sourceKey: "/tmp/panel" },
    status: "enabled",
    enabled: true,
    trusted: true,
    priority: 0,
    pinnedSkills: [],
    fingerprint: "fp",
    manifest: {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id: "panel",
      name: "Panel",
      version: "1.0.0",
      description: "",
      kinds: ["ui-panel"],
      provides: ["ui", "panel"],
      runtime: "declarative",
      inject: [],
      depends: [],
      apiVersion: "1.0.0",
      permissions: [{ permission: "ui.panel" }],
      platforms: [],
      panel: { entry: "index.html", slot: "plugin.detail" },
      inferred: false,
      metadata: {}
    },
    compatibility: { status: "supported", supportedServices: [], missingServices: [], unsupportedApis: [] },
    permissions: [],
    diagnostics: [],
    updatedAt: 1
  };
}

function request(nonce: string, requestId: number, method = "plugin.ping", pluginId = "plugin-a") {
  return {
    type: "request" as const,
    protocol: 1 as const,
    nonce,
    pluginId,
    requestId,
    method,
    params: {}
  };
}

describe("PluginPanelBridge", () => {
  it("合法来源和递增请求可调用受限 API，任意 Daemon 方法被拒绝", async () => {
    const audit = vi.fn();
    const bridge = new PluginPanelBridge({ getPlugin: () => plugin(), auditPanelRpc: audit });
    const session = bridge.createSession("plugin-a", source, "null");
    const response = await bridge.handleEvent({ source, origin: "null", data: request(session.nonce, 0) });
    expect(response).toMatchObject({ requestId: 0, result: { pong: true } });
    const denied = await bridge.handleEvent({ source, origin: "null", data: request(session.nonce, 1, "task.start") });
    expect(denied).toMatchObject({ error: expect.stringContaining("未开放") });
    expect(audit).toHaveBeenCalledWith("plugin-a", "plugin.ping", true);
  });

  it("错误 origin/source/nonce 静默拒绝，重放和倒序 ID 返回错误且不执行", async () => {
    const bridge = new PluginPanelBridge({ getPlugin: () => plugin() });
    const session = bridge.createSession("plugin-a", source, "null");
    expect(await bridge.handleEvent({ source: {}, origin: "null", data: request(session.nonce, 0) })).toBeUndefined();
    expect(await bridge.handleEvent({ source, origin: "https://evil", data: request(session.nonce, 0) })).toBeUndefined();
    expect(await bridge.handleEvent({ source, origin: "null", data: request("wrong", 0) })).toBeUndefined();

    await bridge.handleEvent({ source, origin: "null", data: request(session.nonce, 5) });
    const replay = await bridge.handleEvent({ source, origin: "null", data: request(session.nonce, 5) });
    expect(replay).toMatchObject({ error: expect.stringContaining("递增") });
  });

  it("停用或无面板权限的插件不能建立会话", () => {
    const bridge = new PluginPanelBridge({ getPlugin: () => ({ ...plugin(), enabled: false }) });
    expect(() => bridge.createSession("plugin-a", source)).toThrow(/启用/);
    const noPermission = plugin();
    noPermission.manifest.permissions = [];
    const bridge2 = new PluginPanelBridge({ getPlugin: () => noPermission });
    expect(() => bridge2.createSession("plugin-a", source)).toThrow(/ui.panel/);
  });
});
