import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PLUGIN_MANIFEST_SCHEMA_VERSION, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { loadPanelHtml } from "./load.js";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-panel-"));
  fs.writeFileSync(path.join(root, "index.html"), '<html><head><script src="./app.js"></script></head><body>ok</body></html>');
  fs.writeFileSync(path.join(root, "app.js"), "window.parent.document.body.innerHTML='pwned';");
  fs.writeFileSync(path.join(root, "outside.html"), "outside");
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function record(): PluginRecordView {
  return {
    id: "p", manifestId: "p", name: "p", version: "1.0.0", description: "",
    kinds: ["ui-panel"], provides: ["ui", "panel"], runtime: "declarative",
    source: { kind: "user-agents", sourceKey: root, root }, status: "enabled", enabled: true, trusted: true,
    priority: 0, pinnedSkills: [], fingerprint: "fp",
    manifest: {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION, id: "p", name: "p", version: "1.0.0", description: "",
      kinds: ["ui-panel"], provides: ["ui", "panel"], runtime: "declarative", entry: "index.html",
      inject: [], depends: [], apiVersion: "1.0.0", permissions: [{ permission: "ui.panel" }], platforms: [],
      panel: { entry: "index.html", slot: "plugin.detail" }, inferred: false, metadata: {}
    },
    compatibility: { status: "supported", supportedServices: [], missingServices: [], unsupportedApis: [] },
    permissions: [], diagnostics: [], updatedAt: 1
  };
}

describe("面板 HTML 加载", () => {
  it("内联本地脚本并加入严格 CSP，不把网络脚本带进来", () => {
    const html = loadPanelHtml(record());
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("window.parent.document");
    expect(html).not.toContain('src="./app.js"');
  });

  it("拒绝越界入口和未授权面板", () => {
    const evil = record();
    evil.manifest.panel!.entry = "../outside.html";
    expect(() => loadPanelHtml(evil)).toThrow(/越界/);
    const noPermission = record();
    noPermission.manifest.permissions = [];
    expect(() => loadPanelHtml(noPermission)).toThrow(/ui.panel/);
  });
});
