import React, { useState } from "react";
import { FolderOpen, PackageOpen } from "lucide-react";
import type {
  BotMcpServerConfig,
  MainstreamMcpEntry,
  McpAuthStatusView,
  UserMcpRuntimeStatus
} from "@myagent/protocol-sdk";
import { useI18n } from "../../../lib/i18n";
import { pickFolder, pickPluginZip } from "../../../lib/folder-picker";
import { ChoiceCheck } from "../../Controls";
import { Button, TextInput } from "../primitives";
import { pluginCenterText as t } from "./plugin-center-i18n";
import { installLocalPlugin, installedRecord } from "./plugin-actions";
import { McpMarketSection, McpPresetSetup } from "./McpMarket";
import { NpmInstallForm } from "./NpmInstallForm";
import { PluginResolve } from "./PluginResolve";
import { ExternalMcpImportSection, OfficialMcpRegistrySearch, SmartMcpImportBox } from "./SmartMcpImport";

export function PluginInstall(
  props: React.ComponentProps<typeof PluginResolve> & {
    path: string;
    setPath: (next: string) => void;
    configuredMcpIds?: ReadonlySet<string>;
    userMcpByPreset?: ReadonlyMap<string, BotMcpServerConfig>;
    userMcpAuth?: Readonly<Record<string, McpAuthStatusView>>;
    userMcpRuntime?: Readonly<Record<string, UserMcpRuntimeStatus>>;
    connectingPresetIds?: ReadonlySet<string>;
    mcpBlocker?: string;
    onTogglePreset?: (entry: MainstreamMcpEntry, enabled: boolean) => void;
    onUserMcpSaved?: (server: BotMcpServerConfig) => void;
  }
) {
  const {
    busy, run, request, installed, path, setPath, configuredMcpIds, userMcpByPreset,
    userMcpAuth, userMcpRuntime, connectingPresetIds, mcpBlocker, onTogglePreset, onUserMcpSaved
  } = props;
  const en = useI18n().lang === "en";
  const [method, setMethod] = useState("mcp");
  const [selectedPreset, setSelectedPreset] = useState<MainstreamMcpEntry | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const localKind = /\.zip$/iu.test(path.trim()) ? "zip" : "folder";
  const updatePath = (next: string) => { setPath(next); setConfirmed(false); setError(""); };
  const pick = async (picker: typeof pickFolder | typeof pickPluginZip) => {
    try { const next = await picker(); if (next) updatePath(next); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const install = () => run(async () => {
    const result = await installLocalPlugin({ sourceType: localKind, sourcePath: path, confirmed, autoEnable: true }, request);
    const item = installedRecord(result);
    installed(item.id, item.name);
  });
  const options = [
    ["mcp", en ? "Popular MCP" : "主流 MCP"],
    ["import", en ? "Smart Paste / Sync" : "智能粘贴 / 同步"],
    ["resolve", en ? "Search & link" : "搜索与链接"],
    ["local", en ? "Local" : "本地文件"],
    ["npm", "npm"]
  ];
  return <div className="oc-extension-install">
    <div role="group" aria-label={en ? "Install from" : "安装方式"} className="oc-extension-filter">
      {options.map(([id, name]) => <button key={id} type="button" aria-pressed={method === id} disabled={busy}
        onClick={() => { setConfirmed(false); setSelectedPreset(null); setMethod(id); }}>{name}</button>)}
    </div>
    {method === "mcp" && (
      selectedPreset ? (
        <McpPresetSetup
          entry={selectedPreset}
          existing={userMcpByPreset?.get(selectedPreset.id)}
          initialAuthStatus={userMcpByPreset?.get(selectedPreset.id) ? userMcpAuth?.[userMcpByPreset.get(selectedPreset.id)!.id] : undefined}
          initialRuntime={userMcpByPreset?.get(selectedPreset.id) ? userMcpRuntime?.[userMcpByPreset.get(selectedPreset.id)!.id] : undefined}
          busy={busy}
          blocker={mcpBlocker}
          run={run}
          request={request}
          onBack={() => setSelectedPreset(null)}
          onSaved={(server) => { onUserMcpSaved?.(server); }}
          onConnected={(res) => { if (res.server) onUserMcpSaved?.(res.server); }}
          onToggle={onTogglePreset ? (enabled) => onTogglePreset(selectedPreset, enabled) : undefined}
          onInstalledNpm={(id, label) => installed(id, label)}
        />
      ) : (
        <McpMarketSection
          compact
          showSearch
          configuredIds={configuredMcpIds ?? new Set()}
          userMcpByPreset={userMcpByPreset}
          userMcpAuth={userMcpAuth}
          userMcpRuntime={userMcpRuntime}
          connectingPresetIds={connectingPresetIds}
          busy={busy}
          onToggle={onTogglePreset}
          onSelect={(entry) => setSelectedPreset(entry)}
        />
      )
    )}
    {method === "import" && (
      <div className="space-y-3 pt-2">
        <SmartMcpImportBox
          request={request}
          busy={busy}
          onImported={(servers) => {
            if (servers[0]) onUserMcpSaved?.(servers[0]);
          }}
        />
        <ExternalMcpImportSection
          request={request}
          busy={busy}
          onImported={() => {
            onUserMcpSaved?.({} as BotMcpServerConfig);
          }}
        />
        <OfficialMcpRegistrySearch
          request={request}
          busy={busy}
          onImported={() => {
            onUserMcpSaved?.({} as BotMcpServerConfig);
          }}
        />
      </div>
    )}
    {method === "resolve" && <PluginResolve {...props} />}
    <div hidden={method !== "local"}>
      <TextInput aria-label={t("plugins.install.localPath")} value={path} disabled={busy}
        onChange={e => updatePath(e.target.value)} placeholder={t("plugins.install.localPath")} />
      <div className="my-3 flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => void pick(pickFolder)}><FolderOpen size={14} />{t("plugins.install.pickFolder")}</Button>
        <Button disabled={busy} onClick={() => void pick(pickPluginZip)}><PackageOpen size={14} />{t("plugins.install.pickZip")}</Button>
      </div>
      {error && <div className="my-2 text-xs text-red" role="alert">{error}</div>}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-xs">
          <ChoiceCheck checked={confirmed} disabled={busy || !path.trim()} onChange={setConfirmed} />
          {t("plugins.install.confirmSource")}
        </label>
        <Button variant="primary" disabled={busy || !path.trim() || !confirmed}
          onClick={() => void install()}>{t(`plugins.install.${localKind}`)}</Button>
      </div>
    </div>
    <div hidden={method !== "npm"}>
      <NpmInstallForm key={method} busy={busy} run={run} request={request} installed={installed} />
    </div>
  </div>;
}
