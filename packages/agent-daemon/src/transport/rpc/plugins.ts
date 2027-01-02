import { requireReviewedVersion } from "../../plugin-registry/permission-transitions.js";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { daemonConfig } from "../../config.js";
import { daemonDb } from "../../db/sqlite.js";
import { installPlugin, listPlugins, setPluginEnabled, uninstallPlugin } from "../../system/plugins.js";
import { PluginCenterService } from "../../plugin-registry/service.js";
import { buildPluginDiagnosticsExport } from "../../plugin-registry/diagnostics.js";
import { syncLegacyPlugins } from "../../plugin-registry/legacy.js";
import { pluginRuntime } from "../../plugin-runtime/manager.js";
import {
  getMcpAuthStatus,
  mcpAuthKey,
  readMcpConfigValues,
  saveMcpStaticCredentials
} from "../../mcp/oauth-store.js";
import { recoverDeployments, removeDeployment } from "../../plugin-registry/deployment.js";
import { searchNpmPlugins } from "../../plugin-registry/npm.js";
import { PluginScanner } from "../../plugin-scanner/scanner.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class PluginRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "events" | "tasks">) {}

  pluginCenter = new PluginCenterService(daemonDb.pluginRegistry);
  pluginRuntimeReady: Promise<{ started: string[]; errors: Array<{ pluginId: string; error: string }> } | { error: string }> = Promise.resolve({ started: [], errors: [] });
  pluginScanner = new PluginScanner({
    home: os.homedir(),
    myagentHome: daemonConfig.homeDir,
    projectPaths: daemonDb.listProjects().map((project) => project.path)
  });
  private activeScans = new Map<string, AbortController>();

  start() {
    recoverDeployments(daemonConfig.homeDir);
    syncLegacyPlugins(daemonDb.pluginRegistry, listPlugins());
    this.pluginRuntimeReady = pluginRuntime.sync().catch(error => ({ error: String(error) }));
  }

  private notify(pluginId?: string) {
    this.services.events.broadcast({ type: "pluginV2.changed", pluginId, phase: "registry", status: "completed" });
    this.services.events.broadcast({ type: "models.updated" });
  }

  public change(id: string, update: () => void, fingerprint: unknown, operation: "review" | "disable" = "review") {
    return pluginRuntime.exclusive(async () => {
      const previous = this.pluginCenter.get(id);
      if (previous.source.sourceKey.startsWith("legacy-plugin:")) throw new Error("请通过旧版专家包入口操作");
      daemonDb.transaction(() => {
        if (operation === "review" || fingerprint !== undefined) requireReviewedVersion(this.pluginCenter.get(id), fingerprint);
        update();
      });
      await pluginRuntime.reconcile(undefined, new Set([id]));
      const result = pluginRuntime.decorate(this.pluginCenter.get(id));
      this.notify(id);
      return result;
    });
  }

  readonly routes: RpcRoutes = {
    "plugin.list": ({ reply }) => {
      reply(listPlugins());
    },
    "plugin.install": ({ params, reply }) => {
      const info = installPlugin(String(params.source || ""));
      this.services.events.broadcast({ type: "plugin.installed", pluginId: info.id, name: info.name, expertIds: info.expertIds });
      syncLegacyPlugins(daemonDb.pluginRegistry, listPlugins());
      this.services.events.broadcast({ type: "experts.updated" });
      reply(info);
    },
    "plugin.uninstall": ({ params, reply }) => {
      const res = uninstallPlugin(String(params.pluginId || ""));
      this.services.events.broadcast({ type: "plugin.uninstalled", pluginId: String(params.pluginId), expertIds: res.expertIds });
      syncLegacyPlugins(daemonDb.pluginRegistry, listPlugins());
      this.services.events.broadcast({ type: "experts.updated" });
      reply(res);
    },
    "plugin.toggle": ({ params, reply }) => {
      const info = setPluginEnabled(String(params.pluginId || ""), Boolean(params.enabled));
      this.services.events.broadcast({ type: "plugin.toggled", pluginId: info.id, enabled: info.enabled });
      syncLegacyPlugins(daemonDb.pluginRegistry, listPlugins());
      this.services.events.broadcast({ type: "experts.updated" });
      reply(info);
    },
    "pluginV2.scan": async ({ params, reply }) => {
      const controller = new AbortController();
      const scanId = typeof params.scanId === "string" && /^[\w-]{1,80}$/.test(params.scanId) ? params.scanId : randomUUID();
      if (this.activeScans.has(scanId)) throw new Error("扫描任务已存在");
      this.activeScans.set(scanId, controller);
      let last = 0;
      const progress = () => {
        if (Date.now() - last < 250) return;
        last = Date.now();
        this.services.events.broadcast({ type: "pluginV2.changed", scanId, phase: "scan-progress", status: "running" });
      };
      try {
        progress();
        const result = await pluginRuntime.exclusive(async () => {
          const scan = await this.pluginScanner.scan({
            scanId, signal: controller.signal,
            projectPaths: Array.isArray(params.projectPaths) ? params.projectPaths.map(String) : daemonDb.listProjects().map(p => p.path),
            explicitPaths: Array.isArray(params.explicitPaths) ? params.explicitPaths.map(String)
              : Array.isArray(params.paths) ? params.paths.map(String) : undefined,
            onPlugin: progress
          });
          scan.canceled ||= controller.signal.aborted;
          this.activeScans.delete(scanId);
          const snapshot = daemonDb.transaction(() => this.pluginCenter.ingestScan(scan));
          if (!scan.canceled) {
            await pluginRuntime.reconcile();
            this.services.events.broadcast({ type: "models.updated" });
          }
          return { ...snapshot, plugins: pluginRuntime.listWithRuntime(snapshot.plugins), scannedPaths: scan.scannedPaths,
            durationMs: scan.durationMs, canceled: scan.canceled };
        });
        this.services.events.broadcast({ type: "pluginV2.changed", scanId, phase: "scan-finished", status: result.canceled ? "canceled" : "completed" });
        reply(result);
      } finally { if (this.activeScans.get(scanId) === controller) this.activeScans.delete(scanId); }
    },
    "pluginV2.cancelScan": ({ params, reply }) => {
      let canceled = 0;
      for (const [id, controller] of this.activeScans) {
        if ((!params.scanId || params.scanId === id) && !controller.signal.aborted) {
          controller.abort();
          canceled++;
        }
      }
      reply({ canceled });
    },
    "pluginV2.list": async ({ reply }) => {
      await this.pluginRuntimeReady;
      const snapshot = this.pluginCenter.list();
      reply({ ...snapshot, plugins: pluginRuntime.listWithRuntime(snapshot.plugins) });
    },
    "pluginV2.get": async ({ params, reply }) => {
      await this.pluginRuntimeReady;
      reply(pluginRuntime.decorate(this.pluginCenter.get(String(params.pluginId || ""))));
    },
    "pluginV2.approvePermissions": async ({ params, reply }) => {
      const id = String(params.pluginId || "");
      reply(await this.change(id, () => this.pluginCenter.approveDeclaredPermissions(id), params.fingerprint));
    },
    "pluginV2.setEnabled": async ({ params, reply }) => {
      const id = String(params.pluginId || "");
      reply(await this.change(id, () => {
        if (params.enabled === true && params.approvePermissions === true) this.pluginCenter.approveDeclaredPermissions(id, true);
        this.pluginCenter.setEnabled(id, params.enabled === true);
      }, params.fingerprint, params.enabled === true ? "review" : "disable"));
    },
    "pluginV2.trustProject": async ({ params, reply }) => {
      const trust = await pluginRuntime.exclusive(async () => {
        const value = daemonDb.transaction(() => this.pluginCenter.trustProject({
          projectPath: String(params.projectPath || ""), trusted: params.trusted === true,
          confirmed: params.confirmed === true, fingerprint: params.fingerprint, fingerprints: params.fingerprints,
          pluginIds: Array.isArray(params.pluginIds) ? params.pluginIds.map(String) : undefined
        }));
        await pluginRuntime.reconcile();
        return value;
      });
      this.notify();
      reply(trust);
    },
    "pluginV2.setPriority": ({ params, reply }) => {
      const info = this.pluginCenter.setPriority(String(params.pluginId || ""), Number(params.priority ?? 0));
      this.services.events.broadcast({ type: "pluginV2.changed", pluginId: info.id, phase: "registry", status: "completed" });
      reply(info);
    },
    "pluginV2.setSkillPinned": ({ params, reply }) => {
      const info = this.pluginCenter.setSkillPinned(
        String(params.pluginId || ""),
        String(params.skillName || ""),
        Boolean(params.pinned)
      );
      this.services.events.broadcast({ type: "pluginV2.changed", pluginId: info.id, phase: "registry", status: "completed" });
      reply(info);
    },
    "pluginV2.setPermissions": async ({ params, reply }) => {
      const id = String(params.pluginId || "");
      reply(await this.change(id, () => {
        if (params.permission === undefined) this.pluginCenter.setPermissions(id, params.permissions);
        else this.pluginCenter.decidePermission(id, params.fingerprint, params.permission, params.decision);
      }, params.fingerprint));
    },
    "pluginV2.uninstall": async ({ params, reply }) => {
      const pluginId = String(params.pluginId || "");
      const result = await removeDeployment(daemonConfig.homeDir, pluginId, params.deleteFiles === true, params.fingerprint);
      this.notify(pluginId);
      reply(result);
    },
    "pluginV2.restart": async ({ params, reply }) => {
      const id = String(params.pluginId || "");
      await pluginRuntime.exclusive(async () => {
        if (!this.pluginCenter.get(id).enabled) throw new Error("插件未启用，不能重启");
        await pluginRuntime.retire(id);
        const { errors } = await pluginRuntime.reconcile(undefined, new Set([id]));
        this.notify(id);
        if (errors.length) throw new Error(errors[0].error);
      });
      reply({ restarted: true });
    },
    "pluginV2.config.get": ({ params, reply }) => {
      const id = String(params.pluginId || "");
      const record = this.pluginCenter.get(id);
      const key = mcpAuthKey({ pluginId: id });
      const status = getMcpAuthStatus(key);
      const values = readMcpConfigValues(key);
      reply({
        pluginId: id,
        configSchema: record.manifest.configSchema ?? [],
        authProviders: record.manifest.authProviders ?? [],
        values,
        auth: status
      });
    },
    "pluginV2.config.save": async ({ params, reply }) => {
      const id = String(params.pluginId || "");
      const record = this.pluginCenter.get(id);
      const key = mcpAuthKey({ pluginId: id });
      const mapNullable = (raw: unknown) =>
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? Object.fromEntries(
              Object.entries(raw as Record<string, unknown>).map(([k, v]) => [
                k,
                v === null || v === undefined ? null : String(v)
              ])
            )
          : undefined;
      const config = mapNullable(params.values ?? params.config);
      const env = mapNullable(params.env);
      const headers = mapNullable(params.headers);
      const status = saveMcpStaticCredentials(key, {
        ...(params.bearerToken !== undefined
          ? { bearerToken: params.bearerToken === null ? null : String(params.bearerToken) }
          : {}),
        ...(config ? { config } : {}),
        ...(env ? { env } : {}),
        ...(headers ? { headers } : {})
      });
      if (record.enabled) {
        await pluginRuntime.exclusive(async () => {
          await pluginRuntime.retire(id);
          await pluginRuntime.reconcile(undefined, new Set([id]));
        });
      }
      this.notify(id);
      reply({
        pluginId: id,
        values: readMcpConfigValues(key),
        auth: status,
        plugin: pluginRuntime.decorate(this.pluginCenter.get(id))
      });
    },
    "pluginV2.registry.search": async ({ params, reply }) => {
      const query = String(params.query ?? "");
      const hits = await searchNpmPlugins(query, {
        registry: params.registry ? String(params.registry) : undefined,
        size: Number(params.size ?? 20)
      });
      reply(hits);
    },
    "pluginV2.audit.list": ({ params, reply }) => {
      reply(this.pluginCenter.audit(Number(params.limit ?? 100), params.pluginId ? String(params.pluginId) : undefined));
    },
    "pluginV2.diagnostics": ({ params, reply }) => {
      const info = this.pluginCenter.get(String(params.pluginId || ""));
      reply(info.diagnostics);
    },
    "pluginV2.diagnostics.export": async ({ params, reply }) => {
      const pluginId = params.pluginId ? String(params.pluginId) : undefined;
      const records = pluginRuntime.listWithRuntime(
        pluginId ? [this.pluginCenter.get(pluginId)] : this.pluginCenter.list().plugins
      );
      const auditLimit = Math.min(500, Math.max(1, Number(params.auditLimit ?? 200)));
      const kernel = await this.services.tasks.dag.diagnostics();
      const result = buildPluginDiagnosticsExport({
        plugins: records,
        audits: this.pluginCenter.audit(auditLimit, pluginId),
        kernel
      });
      reply(result);
    }
  };
}
