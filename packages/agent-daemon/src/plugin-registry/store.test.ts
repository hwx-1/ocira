import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import {
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginRecordView
} from "@myagent/protocol-sdk/plugin-kernel";
import { PluginRegistryStore } from "./store.js";
import { PluginCenterService } from "./service.js";

let db: Database.Database;
let now = 1000;

beforeEach(() => {
  db = new Database(":memory:");
  now = 1000;
});

function record(id: string, projectPath?: string, fingerprint = "fp-1"): PluginRecordView {
  return {
    id,
    manifestId: id,
    name: id,
    version: "1.0.0",
    description: "fixture",
    kinds: ["skill"],
    provides: ["skills"],
    runtime: "declarative",
    source: { kind: projectPath ? "project-agents" : "user-agents", sourceKey: `/sources/${id}` },
    status: "discovered",
    enabled: false,
    trusted: false,
    projectPath,
    priority: 0,
    pinnedSkills: [],
    fingerprint,
    manifest: {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id,
      name: id,
      version: "1.0.0",
      description: "fixture",
      kinds: ["skill"],
      provides: ["skills"],
      runtime: "declarative",
      inject: [],
      depends: [],
      apiVersion: "1.0.0",
      permissions: [],
      platforms: [],
      inferred: true,
      metadata: {}
    },
    compatibility: { status: "not-checked", supportedServices: [], missingServices: [], unsupportedApis: [] },
    permissions: [],
    diagnostics: [],
    updatedAt: now
  };
}

describe("PluginRegistryStore 项目信任与启用", () => {
  it("项目插件默认不可启用，确认来源指纹后才可启用", () => {
    const store = new PluginRegistryStore(db, () => now);
    const item = record("project-skill", "/repo");
    store.upsertScanned([item]);
    expect(store.get(item.id)?.trusted).toBe(false);
    expect(() => store.setEnabled(item.id, true)).toThrow(/尚未受信任/);

    store.trustSources("/repo", [{ sourceKey: item.source.sourceKey, fingerprint: "fp-1" }]);
    expect(store.get(item.id)?.trusted).toBe(true);
    store.setEnabled(item.id, true);
    expect(store.get(item.id)?.enabled).toBe(true);

    now += 1;
    store.upsertScanned([{ ...item, fingerprint: "fp-2" }]);
    const changed = store.get(item.id)!;
    expect(changed.enabled).toBe(false);
    expect(changed.trusted).toBe(false);
    expect(() => store.setEnabled(item.id, true)).toThrow(/尚未受信任/);
    expect(store.get(item.id)?.permissions).toEqual([]);
  });

  it("撤销工作区信任会停用全部项目插件，但保留历史审计", () => {
    const store = new PluginRegistryStore(db, () => now);
    const item = record("project-mcp", "/repo");
    store.upsertScanned([item]);
    store.trustSources("/repo", [{ sourceKey: item.source.sourceKey, fingerprint: "fp-1" }]);
    store.setEnabled(item.id, true);
    store.setWorkspaceTrusted("/repo", false);

    expect(store.get(item.id)?.enabled).toBe(false);
    expect(store.getWorkspaceTrust("/repo")?.trusted).toBe(false);
    expect(store.listAudit(50).map((x) => x.action)).toContain("trust_changed");
    expect(store.listAudit(50).map((x) => x.action)).toContain("enabled");
  });
});

describe("PluginRegistryStore 冲突偏好与持久化", () => {
  it("优先级和固定 Skill 跨 store 实例保留，重新扫描不覆盖用户选择", () => {
    const first = new PluginRegistryStore(db, () => now);
    const global = record("global-skill");
    global.projectPath = undefined;
    first.upsertScanned([global]);
    first.setEnabled(global.id, true);
    first.setPriority(global.id, 20);
    first.setSkillPinned(global.id, "demo", true);

    const second = new PluginRegistryStore(db, () => now + 10);
    second.upsertScanned([{ ...global, version: "1.0.1", manifest: { ...global.manifest, version: "1.0.1" } }]);
    const loaded = second.get(global.id)!;
    expect(loaded.enabled).toBe(true);
    expect(loaded.priority).toBe(20);
    expect(loaded.pinnedSkills).toEqual(["demo"]);
    expect(loaded.version).toBe("1.0.1");
  });

  it("RPC 服务层拒绝清单未声明的权限，信任必须显式确认", () => {
    const store = new PluginRegistryStore(db, () => now);
    const item = record("skill");
    store.upsertScanned([item]);
    const center = new PluginCenterService(store);
    expect(() => center.trustProject({ projectPath: "/repo", trusted: true })).toThrow(/confirmed/);
    expect(() => center.setPermissions(item.id, [{ permission: "process.spawn", decision: "allow", commands: ["echo"] }]))
      .toThrow(/未声明/);
  });

  it("升级新增权限时生成差异诊断，停用条目的旧授权也必须重新确认", () => {
    const store = new PluginRegistryStore(db, () => now);
    const item = record("upgraded");
    item.manifest.permissions = [{ permission: "process.spawn", commands: ["node"] }];
    store.upsertScanned([item]);
    store.setPermissions(item.id, [{ permission: "process.spawn", commands: ["node"], decision: "allow", scope: "plugin-version" }]);
    store.setEnabled(item.id, false);

    const upgraded = {
      ...item,
      fingerprint: "fp-2",
      manifest: {
        ...item.manifest,
        permissions: [
          { permission: "process.spawn", commands: ["node"] },
          { permission: "file.write", paths: ["/repo/output"] }
        ] as PluginRecordView["manifest"]["permissions"]
      }
    };
    store.upsertScanned([upgraded]);
    const current = store.get(item.id)!;
    expect(current.permissions).toEqual([]);
    expect(current.diagnostics.some((d) => d.code === "PERMISSIONS_CHANGED" && d.message.includes("file.write"))).toBe(true);
    expect(() => store.setEnabled(item.id, true)).toThrow(/高风险权限/);
    expect(store.listAudit(20, item.id).some((a) => a.action === "permission_changed" && a.decision === "denied")).toBe(true);
  });

  it("不兼容插件不能启用", () => {
    const store = new PluginRegistryStore(db, () => now);
    const item = record("dsh");
    item.compatibility = {
      status: "incompatible",
      supportedServices: [],
      missingServices: ["private.service"],
      unsupportedApis: [],
      reason: "缺少 private.service"
    };
    store.upsertScanned([item]);
    expect(() => store.setEnabled(item.id, true)).toThrow(/不兼容/);
  });
});

it("启用只授予必要权限，明确拒绝不可被批量批准覆盖，单项授权绑定版本", () => {
  const store = new PluginRegistryStore(db, () => now);
  const center = new PluginCenterService(store);
  const item = record("grants");
  item.manifest.permissions = [
    { permission: "process.spawn", commands: ["node"] },
    { permission: "file.read", paths: ["/example"] }
  ];
  store.upsertScanned([item]);
  expect(center.approveDeclaredPermissions(item.id, true).permissions.map(p => p.permission)).toEqual(["process.spawn"]);
  center.decidePermission(item.id, item.fingerprint, "process.spawn", "deny");
  expect(center.approveDeclaredPermissions(item.id).permissions.find(g => g.permission === "process.spawn")?.decision).toBe("deny");
  expect(() => center.decidePermission(item.id, "old", "process.spawn", "allow")).toThrow(/更新/);
  expect(() => center.decidePermission(item.id, item.fingerprint, "env.read", "allow")).toThrow(/无效/);
  expect(() => center.setPermissions(item.id, [{permission: "process.spawn", commands: ["node extra"], decision: "allow"}]))
    .toThrow(/命令超出/);
  const result = center.decidePermission(item.id, item.fingerprint, "process.spawn", "allow");
  expect(result.permissions).toHaveLength(2);
  expect(result.permissions.find(g => g.permission === "process.spawn")).toMatchObject({ decision: "allow", commands: ["node"] });
});
