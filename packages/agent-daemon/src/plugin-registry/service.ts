import {
  needsPluginLaunchGrant,
  type PluginAuditEntry,
  type PluginConflict,
  type PluginRecordView,
  type PluginScanResult,
  type WorkspaceTrustRecord
} from "@myagent/protocol-sdk/plugin-kernel";
import { detectPluginConflicts } from "./conflicts.js";
import type { PluginRegistryStore } from "./store.js";
import { requireReviewedVersion } from "./permission-transitions.js";

export interface PluginCenterSnapshot {
  plugins: PluginRecordView[];
  conflicts: PluginConflict[];
}

export { assertGrantWithinDeclaration } from "./permission-transitions.js";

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
    requireReviewedVersion(current, fingerprint);
    const request = current.manifest.permissions.find(p => p.permission === permission);
    if (!request || (decision !== "allow" && decision !== "deny")) throw new Error("无效的插件权限决定");
    const rest = current.permissions.filter(g => g.permission !== permission && g.manifestFingerprint === fingerprint);
    return this.setPermissions(pluginId, [...rest, { ...request, decision, scope: "plugin-version" }]);
  }

  public setPermissions(pluginId: string, rawGrants: unknown): PluginRecordView {
    return this.store.setPermissions(pluginId, rawGrants);
  }

  public trustProject(params: {
    projectPath: string;
    trusted: boolean;
    confirmed?: boolean;
    pluginIds?: string[];
    fingerprint?: unknown;
    fingerprints?: unknown;
  }): WorkspaceTrustRecord {
    const projectPath = String(params.projectPath ?? "");
    if (!projectPath) throw new Error("projectPath 不能为空");
    if (params.trusted && params.confirmed !== true) {
      throw new Error("信任项目扩展需要用户明确确认（confirmed=true）");
    }
    if (!params.trusted) return this.store.setWorkspaceTrusted(projectPath, false);

    const ids = params.pluginIds;
    if (!ids?.length || new Set(ids).size !== ids.length) throw new Error("请选择已复核的插件来源");
    const versions = params.fingerprints;
    if (params.fingerprint !== undefined && (ids.length !== 1 || versions !== undefined)) {
      throw new Error("请逐个确认来源指纹");
    }
    const normalize = (s: string) => s.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
    const selected = ids.map(id => {
      const record = this.get(id);
      if (!record.projectPath || normalize(record.projectPath) !== normalize(projectPath)) {
        throw new Error("插件来源与目标项目不一致");
      }
      const version = versions && typeof versions === "object" && !Array.isArray(versions) && Object.hasOwn(versions, id)
        ? (versions as Record<string, unknown>)[id] : params.fingerprint;
      requireReviewedVersion(record, version);
      return record;
    });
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
