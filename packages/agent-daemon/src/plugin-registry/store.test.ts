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

describe("授权事务与版本边界", () => {
  function setup() {
    const store = new PluginRegistryStore(db, () => ++now);
    const center = new PluginCenterService(store);
    const a = record("alpha", "/project", "fp-a");
    const b = record("beta", "/project/", "fp-b");
    const other = record("outside", "/different", "fp-c");
    for (const item of [a, b, other]) item.manifest.permissions = [
      { permission: "process.spawn", commands: ["node"] },
      { permission: "file.read", paths: ["/private/sensitive-path"] }
    ];
    store.upsertScanned([a, b, other]);
    const approval = { projectPath: "/project", trusted: true, confirmed: true, pluginIds: [a.id, b.id],
      fingerprints: { [a.id]: a.fingerprint, [b.id]: b.fingerprint } };
    return { store, center, a, b, other, approval };
  }

  it("批量信任必须明确选择每个来源，任一过期或跨项目均不信任整批", () => {
    const { store, center, a, b, other, approval } = setup();
    for (const change of [
      { pluginIds: [] }, { pluginIds: [a.id, a.id] }, { fingerprints: undefined },
      { fingerprints: { [a.id]: a.fingerprint, [b.id]: "stale" } },
      { pluginIds: [a.id, other.id], fingerprints: { [a.id]: a.fingerprint, [other.id]: other.fingerprint } }
    ]) expect(() => center.trustProject({ ...approval, ...change })).toThrow();
    expect(store.get(a.id)?.trusted).toBe(false);
    expect(store.get(b.id)?.trusted).toBe(false);
    expect(() => center.approveDeclaredPermissions(a.id)).toThrow(/信任/);
  });

  it("撤信清除授权和所有来源信任，重新信任一个来源不会恢复同项目其他插件", () => {
    const { store, center, a, b, other, approval } = setup();
    center.trustProject(approval);
    center.trustProject({ projectPath: other.projectPath!, confirmed: true, trusted: true,
      pluginIds: [other.id], fingerprint: other.fingerprint });
    for (const item of [a, b, other]) {
      center.approveDeclaredPermissions(item.id);
      store.setEnabled(item.id, true);
    }
    center.decidePermission(b.id, b.fingerprint, "file.read", "deny");
    center.trustProject({ projectPath: "/project/", trusted: false });
    const restarted = new PluginRegistryStore(db);
    new PluginCenterService(restarted).trustProject({ projectPath: "/project", confirmed: true, trusted: true,
      pluginIds: [a.id], fingerprint: a.fingerprint });
    expect(restarted.get(a.id)).toMatchObject({ trusted: true, enabled: false, permissions: [] });
    expect(restarted.get(b.id)).toMatchObject({ trusted: false, enabled: false,
      permissions: [{ permission: "file.read", decision: "deny" }] });
    expect(restarted.get(other.id)).toMatchObject({ trusted: true, enabled: true });
    expect(restarted.get(other.id)?.permissions).toHaveLength(2);
    expect(restarted.listAudit(30, a.id).find(e => e.metadata.cause === "project-revoked"))
      .toMatchObject({ decision: "denied", metadata: { before: "allow", after: null } });
  });

  it("清除旧客户端撤信后遗留的授权，版本回退与移除再扫描都不能复活信任", () => {
    const { store, center, a, b, approval } = setup();
    center.trustProject(approval);
    center.approveDeclaredPermissions(b.id);
    db.prepare("UPDATE plugin_workspace_trust SET trusted=0 WHERE project_path=?").run("/project");
    const one = { projectPath: "/project", trusted: true, confirmed: true, pluginIds: [a.id], fingerprint: a.fingerprint };
    center.trustProject(one);
    expect(store.get(b.id)).toMatchObject({ trusted: false, permissions: [] });
    store.upsertScanned([{ ...a, fingerprint: "replacement" }]);
    store.upsertScanned([a]);
    expect(store.get(a.id)?.trusted).toBe(false);
    center.trustProject(one);
    store.remove(a.id);
    store.upsertScanned([a]);
    expect(store.get(a.id)?.trusted).toBe(false);
  });

  it("只为发生变化的单项记账，保留相邻授权时间，不保存路径，也不能通过省略目标放宽范围", () => {
    const { store, center, a, approval } = setup();
    center.trustProject(approval);
    const original = center.approveDeclaredPermissions(a.id);
    const updated = center.decidePermission(a.id, a.fingerprint, "file.read", "deny");
    center.decidePermission(a.id, a.fingerprint, "file.read", "deny");
    expect(updated.permissions[0].grantedAt).toBe(original.permissions[0].grantedAt);
    const audits = store.listAudit(10, a.id).filter(e => e.action === "permission_changed");
    expect(audits).toHaveLength(3);
    expect(audits[0]).toMatchObject({ permission: "file.read", decision: "denied",
      metadata: { before: "allow", after: "deny", fingerprint: "fp-a", cause: "review", scope: "plugin-version" } });
    expect(JSON.stringify(audits)).not.toContain("sensitive-path");
    expect(() => center.setPermissions(a.id, [{ ...original.permissions[0], manifestFingerprint: "old" }])).toThrow(/指纹/);
    expect(() => center.setPermissions(a.id, [{ permission: "file.read", decision: "allow" }])).toThrow(/范围/);
    expect(center.setPermissions(a.id, []).permissions).toMatchObject([{ permission: "file.read", decision: "deny" }]);
  });

  it("直接经注册服务撤销启动权限也在同一事务停用插件", () => {
    const { store, center, a, approval } = setup();
    center.trustProject(approval);
    center.approveDeclaredPermissions(a.id);
    store.setEnabled(a.id, true);
    expect(center.decidePermission(a.id, a.fingerprint, "process.spawn", "deny").enabled).toBe(false);
    expect(store.get(a.id)?.status).toBe("disabled");
    expect(store.listAudit(2, a.id).map(e => e.action)).toEqual(["disabled", "permission_changed"]);
  });

  it("写审计失败时授权与现有工作区状态一起回滚", () => {
    const { store, center, a, approval } = setup();
    center.trustProject(approval);
    db.exec("CREATE TRIGGER refuse_audit BEFORE INSERT ON plugin_audit_log WHEN NEW.action='permission_changed' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
    expect(() => center.approveDeclaredPermissions(a.id)).toThrow(/audit unavailable/);
    expect(store.get(a.id)?.permissions).toEqual([]);
    db.exec("DROP TRIGGER refuse_audit");
    center.approveDeclaredPermissions(a.id);
    db.exec("CREATE TRIGGER refuse_audit BEFORE INSERT ON plugin_audit_log WHEN NEW.action='permission_changed' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
    expect(() => center.trustProject({ projectPath: "/project", trusted: false })).toThrow(/audit unavailable/);
    expect(store.get(a.id)?.trusted).toBe(true);
    expect(store.get(a.id)?.permissions).toHaveLength(2);
  });
});
