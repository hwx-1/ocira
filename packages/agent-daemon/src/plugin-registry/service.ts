import {
  PluginPermissionGrantSchema,
  needsPluginLaunchGrant,
  type PluginAuditEntry,
  type PluginConflict,
  type PluginPermissionGrant,
  type PluginRecordView,
  type WorkspaceTrustRecord
} from "@myagent/protocol-sdk/plugin-kernel";
import { detectPluginConflicts } from "./conflicts.js";
import type { PluginRegistryStore } from "./store.js";
import { isLexicalPathWithinRoot, type PluginPermissionRequest, type PluginScanResult } from "@myagent/protocol-sdk/plugin-kernel";

export interface PluginCenterSnapshot {
  plugins: PluginRecordView[];
  conflicts: PluginConflict[];
}

function everyDeclared(requested: string[] | undefined, declared: string[] | undefined, matches: (value: string, allowed: string) => boolean): boolean {
  if (!requested?.length) return true;
  if (!declared?.length) return false;
  return requested.every((value) => declared.some((allowed) => matches(value, allowed)));
}

/** 授权范围只能收窄，不能借 setPermissions 增加清单之外的路径/主机/命令/变量。 */
export function assertGrantWithinDeclaration(grant: PluginPermissionRequest, declaration: PluginPermissionRequest): void {
  if (!everyDeclared(grant.paths, declaration.paths, (candidate, root) => isLexicalPathWithinRoot(root, candidate))) {
    throw new Error(`${grant.permission} 授权路径超出清单声明`);
  }
  if (!everyDeclared(grant.hosts, declaration.hosts, (candidate, allowed) => candidate === allowed)) {
    throw new Error(`${grant.permission} 授权主机超出清单声明`);
  }
  if (!everyDeclared(grant.commands, declaration.commands, (candidate, allowed) => candidate === allowed)) {
    throw new Error(`${grant.permission} 授权命令超出清单声明`);
  }
  if (!everyDeclared(grant.envKeys, declaration.envKeys, (candidate, allowed) => candidate === allowed && candidate !== "*")) {
    throw new Error(`${grant.permission} 环境变量超出清单声明，且禁止 *`);
  }
}

export class PluginCenterService {
  constructor(private readonly store: PluginRegistryStore) {}

  public list(): PluginCenterSnapshot {
    const plugins = this.store.list();
    return { plugins, conflicts: detectPluginConflicts(plugins) };
  }

  /** 扫描结果只合并登记与用户偏好，不在这里启动任何运行时。 */
  public ingestScan(scan: PluginScanResult): PluginCenterSnapshot & { diagnostics: PluginScanResult["diagnostics"]; scanId: string } {
    if (scan.canceled) return { ...this.list(), diagnostics: scan.diagnostics, scanId: scan.scanId };
    const previous = this.store.list();
    // A discovery scan is not an upgrade. Its manifest-only fingerprint
    // cannot replace the full package digest or the install receipt.
    const deployments = new Map(previous.filter(r => r.manifest.metadata.deploymentId)
      .map(r => [r.source.root, r]));
    const discovered = scan.plugins.filter(r => !deployments.has(r.source.root));
    this.store.upsertScanned(discovered);
    const removed = this.store.removeMissingFromScan(
      scan.plugins,
      previous.filter(r => !r.manifest.metadata.deploymentId),
      scan.scannedPaths,
      scan.diagnostics
    );
    this.store.audit({
      action: "scan",
      decision: "recorded",
      summary: `扫描完成：${scan.plugins.length} 个条目，${scan.diagnostics.length} 条诊断`,
      metadata: { scanId: scan.scanId, durationMs: scan.durationMs, canceled: scan.canceled, removedMissing: removed }
    });
    return { ...this.list(), diagnostics: scan.diagnostics, scanId: scan.scanId };
  }

  public get(pluginId: string): PluginRecordView {
    const record = this.store.get(pluginId);
    if (!record) throw new Error(`插件未登记: ${pluginId}`);
    return record;
  }

  public setEnabled(pluginId: string, enabled: boolean): PluginRecordView {
    return this.store.setEnabled(pluginId, enabled);
  }

  public setPriority(pluginId: string, priority: number): PluginRecordView {
    return this.store.setPriority(pluginId, priority);
  }

  public setSkillPinned(pluginId: string, skillName: string, pinned: boolean): PluginRecordView {
    return this.store.setSkillPinned(pluginId, skillName, pinned);
  }

  /** Preserve prior refusals and narrower grants. Enabling only grants missing launch requirements. */
  public approveDeclaredPermissions(pluginId: string, launchOnly = false): PluginRecordView {
    const current = this.get(pluginId);
    const grants = current.permissions.filter(g => g.manifestFingerprint === current.fingerprint);
    for (const request of current.manifest.permissions) {
      if (launchOnly && !needsPluginLaunchGrant(request.permission, current.kinds)) continue;
      if (!grants.some(g => g.permission === request.permission)) {
        grants.push({ ...request, decision: "allow", scope: "plugin-version" });
      }
    }
    return this.setPermissions(pluginId, grants);
  }

  /** Change one grant against the current registry snapshot, never a stale copy of sibling grants. */
  public decidePermission(pluginId: string, fingerprint: unknown, permission: unknown, decision: unknown): PluginRecordView {
    const current = this.get(pluginId);
    if (!fingerprint || fingerprint !== current.fingerprint) throw new Error("插件已更新，请重新核对权限");
    const request = current.manifest.permissions.find(p => p.permission === permission);
    if (!request || (decision !== "allow" && decision !== "deny")) throw new Error("无效的插件权限决定");
    const rest = current.permissions.filter(g => g.permission !== permission && g.manifestFingerprint === fingerprint);
    return this.setPermissions(pluginId, [...rest, { ...request, decision, scope: "plugin-version" }]);
  }

  public setPermissions(pluginId: string, rawGrants: unknown): PluginRecordView {
    const current = this.get(pluginId);
    const grants = PluginPermissionGrantSchema.array().parse(rawGrants);
    if (new Set(grants.map(g => g.permission)).size !== grants.length) throw new Error("不能重复提交同一权限");
    const declarations = new Map(current.manifest.permissions.map((p) => [p.permission, p]));
    for (const grant of grants) {
      const declaration = declarations.get(grant.permission);
      if (!declaration) {
        throw new Error(`不能授予清单未声明的权限: ${grant.permission}`);
      }
      assertGrantWithinDeclaration(grant, declaration);
    }
    const stamped: PluginPermissionGrant[] = grants.map((grant) => ({
      ...grant,
      grantedAt: Date.now(),
      manifestFingerprint: current.fingerprint
    }));
    return this.store.setPermissions(pluginId, stamped);
  }

  public trustProject(params: {
    projectPath: string;
    trusted: boolean;
    confirmed?: boolean;
    pluginIds?: string[];
  }): WorkspaceTrustRecord {
    const projectPath = String(params.projectPath ?? "");
    if (!projectPath) throw new Error("projectPath 不能为空");
    if (params.trusted && params.confirmed !== true) {
      throw new Error("信任项目扩展需要用户明确确认（confirmed=true）");
    }
    if (!params.trusted) return this.store.setWorkspaceTrusted(projectPath, false);

    const selected = this.store.list().filter((record) => {
      if (record.projectPath?.replaceAll("\\", "/").replace(/\/+$/, "") !== projectPath.replaceAll("\\", "/").replace(/\/+$/, "")) return false;
      return !params.pluginIds?.length || params.pluginIds.includes(record.id);
    });
    if (selected.length === 0) throw new Error("该项目没有可信任的已扫描插件来源");
    this.store.trustSources(
      projectPath,
      selected.map((record) => ({ sourceKey: record.source.sourceKey, fingerprint: record.fingerprint }))
    );
    this.store.audit({
      projectPath,
      action: "trust_changed",
      decision: "allowed",
      summary: `确认信任 ${selected.length} 个项目插件来源`
    });
    return this.store.getWorkspaceTrust(projectPath)!;
  }

  public audit(limit = 100, pluginId?: string): PluginAuditEntry[] {
    return this.store.listAudit(limit, pluginId);
  }

  public remove(pluginId: string): void {
    this.store.remove(pluginId);
  }

  public getWorkspaceTrust(projectPath: string): WorkspaceTrustRecord | undefined {
    return this.store.getWorkspaceTrust(projectPath);
  }
}
