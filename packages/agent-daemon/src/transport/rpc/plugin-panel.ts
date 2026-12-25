import path from "node:path";
import { daemonDb } from "../../db/sqlite.js";
import { PluginPanelMessageSchema } from "@myagent/protocol-sdk/plugin-kernel";
import { providerRegistry } from "../../model-provider-runtime/global.js";
import { PluginPanelBridge } from "../../plugin-panels/bridge.js";
import { loadPanelHtml } from "../../plugin-panels/load.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class PluginPanelRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "events" | "plugins">) {}

  private panelBridge = new PluginPanelBridge({
    getPlugin: (pluginId) => daemonDb.pluginRegistry.get(pluginId),
    auditPanelRpc: (pluginId, method, allowed) => daemonDb.pluginRegistry.audit({
      pluginId,
      action: "panel_rpc",
      decision: allowed ? "allowed" : "denied",
      summary: `面板 RPC ${method}`
    })
  });

  readonly routes: RpcRoutes = {
    "pluginV2.panel.open": ({ params, ws, reply }) => {
      const pluginId = String(params.pluginId || "");
      const info = this.services.plugins.pluginCenter.get(pluginId);
      const html = loadPanelHtml(info);
      const session = this.panelBridge.createSession(pluginId, `desktop:${ws}`, "opaque");
      reply({ html, nonce: session.nonce, protocol: 1 });
    },
    "pluginV2.panel.message": async ({ params, ws, reply }) => {
      const parsed = PluginPanelMessageSchema.safeParse(params.message);
      if (!parsed.success) throw new Error("面板消息格式非法");
      const response = await this.panelBridge.handleEvent({
        source: `desktop:${ws}`,
        origin: "opaque",
        data: parsed.data
      });
      reply(response ?? null);
    },
    "pluginV2.panel.close": ({ params, reply }) => {
      this.panelBridge.closeSession(String(params.pluginId || ""));
      reply({ closed: true });
    },
    "pluginV2.provider.register": async ({ params, reply }) => {
      const pluginId = String(params.pluginId || "");
      const info = this.services.plugins.pluginCenter.get(pluginId);
      if (!info.enabled || !info.manifest.kinds.includes("model-provider")) throw new Error("Provider 插件未启用或类型不匹配");
      const entry = info.manifest.entry;
      if (!entry) throw new Error("Provider 缺少入口");
      const directory = info.source.root ?? path.dirname(info.source.manifestPath ?? "");
      const models = await providerRegistry.register({
        providerId: info.id,
        entry: path.isAbsolute(entry) ? entry : path.resolve(directory, entry),
        cwd: directory,
        env: {},
        enableNodePermissions: true,
        readRoots: [directory]
      });
      this.services.events.broadcast({ type: "models.updated" });
      reply({ models });
    },
    "pluginV2.provider.setEnabled": async ({ params, reply }) => {
      const pluginId = String(params.pluginId || "");
      const enabled = Boolean(params.enabled);
      await providerRegistry.setEnabled(pluginId, enabled);
      daemonDb.pluginRegistry.setEnabled(pluginId, enabled);
      this.services.events.broadcast({ type: "models.updated" });
      reply({ ok: true });
    }
  };
}
