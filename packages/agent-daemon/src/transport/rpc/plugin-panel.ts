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
      const session = this.panelBridge.createSession(pluginId, ws, "opaque");
      reply({ html, nonce: session.nonce, protocol: 1 });
    },
    "pluginV2.panel.message": async ({ params, ws, reply }) => {
      const parsed = PluginPanelMessageSchema.safeParse(params.message);
      if (!parsed.success) throw new Error("面板消息格式非法");
      const response = await this.panelBridge.handleEvent({
        source: ws,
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
      const current = await this.services.plugins.change(pluginId, () => {}, info.fingerprint);
      if (current.runtimeState?.lastError) throw new Error(current.runtimeState.lastError);
      reply({ models: providerRegistry.taskModels().filter(model => model.providerId === pluginId) });
    },
    "pluginV2.provider.setEnabled": async ({ params, reply }) => {
      const pluginId = String(params.pluginId || "");
      const current = await this.services.plugins.change(pluginId, () => {
        if (!this.services.plugins.pluginCenter.get(pluginId).kinds.includes("model-provider")) throw new Error("类型不匹配");
        this.services.plugins.pluginCenter.setEnabled(pluginId, params.enabled === true);
      }, params.fingerprint, params.enabled === true ? "review" : "disable");
      if (current.runtimeState?.lastError) throw new Error(current.runtimeState.lastError);
      reply({ ok: true });
    }
  };
}
