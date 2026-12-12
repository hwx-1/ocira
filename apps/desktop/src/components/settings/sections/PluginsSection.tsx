import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { PluginInfo } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader, Switch } from "../primitives";
import { PluginCenter } from "./PluginCenter";

/** 插件：全局许可 + 单个插件启用开关（安装 / 卸载仍在「插件」面板） */
export function PluginsSection() {
  useI18n();
  const { daemon, connected } = useSettings();
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!connected) return;
    setLoading(true);
    try {
      setPlugins(await daemonRpc.request<PluginInfo[]>("plugin.list", {}));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connected]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (pluginId: string, enabled: boolean) => {
    try {
      await daemonRpc.request("plugin.toggle", { pluginId, enabled });
      setPlugins((prev) => prev.map((plugin) => (plugin.id === pluginId ? { ...plugin, enabled } : plugin)));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div>
      <SectionHeader title={t("plugins.title")} desc={t("plugins.desc")} />

      <PluginCenter />

      <Card title={t("plugins.global")}>
        <Row label={t("plugins.allowAll")} desc={t("plugins.allowAllDesc")}>
          <Switch
            checked={daemon.settings.plugins.allowAll}
            disabled={!connected}
            onChange={(allowAll) => void daemon.update({ plugins: { allowAll } })}
          />
        </Row>
        <Note>{t("plugins.installNote")}</Note>
      </Card>

      <Card
        title={t("plugins.installed")}
        right={
          <Button onClick={() => void load()} disabled={!connected} busy={loading}>
            <RefreshCw size={13} />
            {t("common.refresh")}
          </Button>
        }
      >
        {plugins.length === 0 && <div className="text-xs text-fg-faint">{t("plugins.empty")}</div>}
        {plugins.map((plugin) => (
          <Row
            key={plugin.id}
            label={plugin.name}
            desc={`${plugin.version} · ${plugin.expertIds.length} ${t("plugins.experts")} · ${plugin.description}`}
          >
            <Switch
              checked={plugin.enabled}
              disabled={!connected}
              label={plugin.name}
              onChange={(enabled) => void toggle(plugin.id, enabled)}
            />
          </Row>
        ))}
        {message && <Note tone="err">{message}</Note>}
      </Card>
    </div>
  );
}
