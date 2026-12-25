import os from "node:os";
import { daemonConfig } from "../../config.js";
import { daemonDb } from "../../db/sqlite.js";
import { installPlugin, listPlugins, setPluginEnabled, uninstallPlugin } from "../../system/plugins.js";
import { PluginCenterService } from "../../plugin-registry/service.js";
import { buildPluginDiagnosticsExport } from "../../plugin-registry/diagnostics.js";
import { syncLegacyPlugins } from "../../plugin-registry/legacy.js";
import { pluginRuntime } from "../../plugin-runtime/manager.js";
import { ownsManagedPluginDirectory, removeManagedPluginDir } from "../../plugin-registry/install.js";
import { searchNpmPlugins } from "../../plugin-registry/npm.js";
import { providerRegistry } from "../../model-provider-runtime/global.js";
import { dshRuntime } from "../../dsh/runtime.js";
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

  readonly routes: RpcRoutes = {
    "plugin.list": ({ reply }) => {
      reply(listPlugins());
    },
    "plugin.install": ({ params, reply }) => {
      const info = installPlugin(String(params.source || ""));
      this.services.events.broadcast({ type: "plugin.installed", pluginId: info.id, name: info.name, expertIds: info.expertIds });
      this.services.events.broadcast({ type: "experts.updated" });
      reply(info);
    },
    "plugin.uninstall": ({ params, reply }) => {
      const res = uninstallPlugin(String(params.pluginId || ""));
      this.services.events.broadcast({ type: "plugin.uninstalled", pluginId: String(params.pluginId), expertIds: res.expertIds });
      this.services.events.broadcast({ type: "experts.updated" });
      reply(res);
    },
    "plugin.toggle": ({ params, reply }) => {
      const info = setPluginEnabled(String(params.pluginId || ""), Boolean(params.enabled));
      this.services.events.broadcast({ type: "plugin.toggled", pluginId: info.id, enabled: info.enabled });
      this.services.events.broadcast({ type: "experts.updated" });
      reply(info);
    },
    "pluginV2.scan": async ({ params, reply }) => {
      const controller = new AbortController();
      const scan = await this.pluginScanner.scan({
        signal: controller.signal,
        projectPaths: Array.isArray(params.projectPaths)
          ? params.projectPaths.map(String)
          : daemonDb.listProjects().map((project) => project.path),
        explicitPaths: Array.isArray(params.explicitPaths)
          ? params.explicitPaths.map(String)
          : Array.isArray(params.paths) ? params.paths.map(String) : undefined,
        onPlugin: () => this.services.events.broadcast({ type: "pluginV2.changed", phase: "scan-progress", status: "running" })
      });
      this.activeScans.set(scan.scanId, controller);
      const result = this.pluginCenter.ingestScan(scan);
      this.activeScans.delete(scan.scanId);
      if (!scan.canceled) {
        this.pluginRuntimeReady = pluginRuntime.sync();
        await this.pluginRuntimeReady;
      }
      this.services.events.broadcast({ type: "pluginV2.changed", scanId: scan.scanId, phase: "scan-finished", status: scan.canceled ? "canceled" : "completed" });
      reply({ ...result, scannedPaths: scan.scannedPaths, durationMs: scan.durationMs });
    },
    "pluginV2.cancelScan": ({ reply }) => {
      for (const controller of this.activeScans.values()) controller.abort();
      reply({ canceled: this.activeScans.size });
    },
    "pluginV2.list": ({ reply }) => {
      syncLegacyPlugins(daemonDb.pluginRegistry, listPlugins());
      const snapshot = this.pluginCenter.list();
      reply({ ...snapshot, plugins: pluginRuntime.listWithRuntime(snapshot.plugins) });
    },
    "pluginV2.get": ({ params, reply }) => {
      const info = this.pluginCenter.get(String(params.pluginId || ""));
      reply(pluginRuntime.decorate(info));
    },
    "pluginV2.approvePermissions": ({ params, reply }) => {
      const info = this.pluginCenter.approveDeclaredPermissions(String(params.pluginId || ""));
      reply(info);
    },
    "pluginV2.setEnabled": async ({ params, reply }) => {
      if (params.approvePermissions === true) this.pluginCenter.approveDeclaredPermissions(String(params.pluginId || ""));
      const info = this.pluginCenter.setEnabled(String(params.pluginId || ""), Boolean(params.enabled));
      if (info.manifest.kinds.includes("model-provider")) {
        if (info.enabled && providerRegistry.list().some((entry) => entry.providerId === info.id)) {
          await providerRegistry.setEnabled(info.id, true);
        } else if (!info.enabled) {
          if (providerRegistry.list().some((entry) => entry.providerId === info.id)) await providerRegistry.setEnabled(info.id, false);
        }
      }
      this.pluginRuntimeReady = pluginRuntime.sync();
      await this.pluginRuntimeReady;
      const runtimeInfo = pluginRuntime.decorate(this.pluginCenter.get(info.id));
      this.services.events.broadcast({ type: "pluginV2.changed", pluginId: info.id, phase: "runtime", status: runtimeInfo.status });
      reply(runtimeInfo);
    },
    "pluginV2.trustProject": async ({ params, reply }) => {
      const trust = this.pluginCenter.trustProject({
        projectPath: String(params.projectPath || ""),
        trusted: Boolean(params.trusted),
        confirmed: params.confirmed === true,
        pluginIds: Array.isArray(params.pluginIds) ? params.pluginIds.map(String) : undefined
      });
      this.pluginRuntimeReady = pluginRuntime.sync().catch((error) => ({ error: String(error) }));
      await this.pluginRuntimeReady;
      this.services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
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
    "pluginV2.setPermissions": ({ params, reply }) => {
      const info = this.pluginCenter.setPermissions(String(params.pluginId || ""), params.permissions);
      this.services.events.broadcast({ type: "pluginV2.changed", pluginId: info.id, phase: "registry", status: "completed" });
      reply(info);
    },
    "pluginV2.uninstall": async ({ params, reply }) => {
      const pluginId = String(params.pluginId || "");
      const info = this.pluginCenter.get(pluginId);
      const ownsFiles = ownsManagedPluginDirectory(daemonConfig.homeDir, info.source);
      if (ownsFiles && params.deleteFiles === true) {
        const logical = info.manifestId.replace(/^@/, "").replaceAll("/", "__");
        removeManagedPluginDir(daemonConfig.homeDir, logical);
      }
      this.pluginCenter.remove(pluginId);
      this.pluginRuntimeReady = pluginRuntime.sync();
      await this.pluginRuntimeReady;
      this.services.events.broadcast({ type: "pluginV2.changed", pluginId, phase: "registry", status: "completed" });
      reply({ removed: true, filesDeleted: Boolean(ownsFiles && params.deleteFiles) });
    },
    "pluginV2.restart": async ({ params, reply }) => {
      const info = this.pluginCenter.get(String(params.pluginId || ""));
      if (!info.enabled) throw new Error("插件未启用，不能重启");
      if (info.manifest.kinds.includes("mcp-server")) pluginRuntime.mcp.stopServer(info.id);
      if (info.runtime === "node-child"
        && !info.manifest.kinds.includes("model-provider")
        && !info.manifest.kinds.includes("dsh-plugin")) {
        await pluginRuntime.processes.stop(info.id);
      }
      if (info.manifest.kinds.includes("dsh-plugin")) await dshRuntime.stop(info.id);
      if (info.manifest.kinds.includes("model-provider") && providerRegistry.list().some((p) => p.providerId === info.id)) {
        await providerRegistry.unregister(info.id);
      }
      this.pluginRuntimeReady = pluginRuntime.sync();
      const sync = await this.pluginRuntimeReady;
      const error = "errors" in sync ? sync.errors.find((item) => item.pluginId === info.id) : undefined;
      if (error) throw new Error(error.error);
      this.services.events.broadcast({ type: "pluginV2.changed", pluginId: info.id, phase: "runtime", status: "running" });
      reply({ restarted: true });
    },
    "pluginV2.registry.search": async ({ params, reply }) => {
      const query = String(params.query ?? "").slice(0, 200);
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
