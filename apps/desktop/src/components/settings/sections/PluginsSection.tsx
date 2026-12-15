import React, { useRef, useState } from "react";
import { t, useI18n } from "../../../lib/i18n";
import { pluginCenterText as pluginText } from "./plugin-center-i18n";
import { useSettings } from "../context";
import { Card, Note, Row, SectionHeader, Switch } from "../primitives";
import { PluginCenter } from "./PluginCenter";

/** The switch gates legacy expert routing, not all plugin runtimes or permissions. */
export function PluginsSection() {
  useI18n();
  const { daemon, connected } = useSettings();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(false);
  const update = async (allowAll: boolean) => {
    if (active.current || !connected) return;
    active.current = true;
    setSaving(true);
    setError("");
    try { await daemon.update({ plugins: { allowAll } }); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { active.current = false; setSaving(false); }
  };
  return (
    <div>
      <SectionHeader title={t("plugins.title")} desc={t("plugins.desc")} />
      <Card>
        <Row label={pluginText("plugins.legacyRouting")} desc={pluginText("plugins.legacyRoutingDesc")}>
          <Switch checked={daemon.settings.plugins.allowAll} label={pluginText("plugins.legacyRouting")}
            disabled={!connected || saving} onChange={(allowAll) => void update(allowAll)} />
        </Row>
        {error && <div role="alert"><Note tone="err">{error}</Note></div>}
      </Card>
      <PluginCenter />
    </div>
  );
}
