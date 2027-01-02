import { createPortal } from "react-dom";
import { FigmaConnection } from "./FigmaConnection";
import { McpServices, McpPolicyNotice } from "./McpServices";
import { PluginConfigPanel } from "./SmartMcpImport";
import { mcpIssue, mcpTargetLabel } from "./mcp-present";
import { usePluginConfirmation } from "./PluginConfirmation";
import { filterMainstreamMcp, McpAuthVaultPanel, McpMarketSection, McpPresetSetup } from "./McpMarket";
import { PluginInstall } from "./PluginInstall";
import { buildCatalog, emptyCatalog, matchesCategory, searchCatalog, type Extension, type PluginCatalog, type Category } from "./plugin-catalog";
import { BUILTIN_META, canToggleExtension, ExtensionDialog, PluginCategories, PluginShelf, PluginState } from "./PluginShelf";
import type { PluginsHarnessModalProps } from "../../PluginsHarnessModal";
import "../../../styles/plugin-library.css";
import "../../../styles/mcp-services.css";
import {
  type PluginRpcRequest, pluginOriginLabel, pluginRelease, decidePluginPermission, permissionText, highRiskPermissions,
  legacyPluginId, removePluginWithConfirmation, setPluginEnabledWithConfirmation
} from "./plugin-actions";
export * from "./plugin-actions";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Loader2, ScanSearch, Plus, RefreshCw, Search, ShieldCheck, Puzzle, Trash2, X } from "lucide-react";
import {
  figmaConnectionKind,
  findMainstreamMcpById,
  matchMainstreamMcpServer,
  mcpCatalogTargetText,
  type BotMcpServerConfig,
  type MainstreamMcpEntry,
  type McpAuthStatusView,
  type UserMcpConnectResult,
  type UserMcpRuntimeStatus
} from "@myagent/protocol-sdk";
import type { PluginConflict, PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { useI18n } from "../../../lib/i18n";
import { pluginCenterText as t } from "./plugin-center-i18n";
import { McpBrandIcon } from "../../McpIcon";
import { PluginPanelFrame } from "../../PluginPanelFrame";
import { useSettings } from "../context";
import { Button, Note, Row, Switch, TextInput } from "../primitives";

const requestRpc: PluginRpcRequest = (method, params) => daemonRpc.request(method, params);

export function PluginStatusBadge({ plugin }: { plugin: Pick<PluginRecordView, "status" | "runtimeState"> }) {
  const count = plugin.runtimeState?.toolCount;
  const title = plugin.status + (count ? " · " + count + " tools" : "");
  return <PluginState status={plugin.runtimeState?.lastError ? "error" : plugin.runtimeState?.status ?? plugin.status} title={title} />;
}

export function PluginRuntimeError({ plugin }: { plugin: Pick<PluginRecordView, "runtimeState"> }) {
  if (!plugin.runtimeState?.lastError) return null;
  return <Note tone="err">{plugin.runtimeState.lastError}</Note>;
}

/** 详情中的兼容/扫描诊断；独立组件便于服务端渲染回归。 */
export function PluginDiagnosticNotes({ plugin }: {
  plugin: Pick<PluginRecordView, "compatibility" | "diagnostics">;
}) {
  return (
    <>
      {plugin.compatibility.missingServices.length > 0 && (
        <Note tone="err">{t("plugins.missingServices")}: {plugin.compatibility.missingServices.join(", ")}</Note>
      )}
      {plugin.diagnostics.length > 0 && (
        <Note tone="err">{plugin.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n")}</Note>
      )}
    </>
  );
}

export function PluginConflictNote({ conflicts }: { conflicts: PluginConflict[] }) {
  if (conflicts.length === 0) return null;
  return (
    <Note tone="warn">
      {t("plugins.conflictCount", { count: conflicts.length })}：{conflicts.slice(0, 2).map((c) => c.message).join("；")}
    </Note>
  );
}

/** 不兼容/未信任项不能通过普通开关强行启用；运行时错误才显示重启。 */
export function canRestartPlugin(plugin: Pick<PluginRecordView, "enabled" | "runtime" | "compatibility"> & Partial<Pick<PluginRecordView, "kinds">>): boolean {
  return plugin.enabled
    && (plugin.runtime !== "declarative" || !!plugin.kinds?.includes("mcp-server"))
    && plugin.compatibility.status !== "incompatible"
    && plugin.compatibility.status !== "partial";
}

export async function exportPluginDiagnostics(pluginId: string | undefined, request: PluginRpcRequest): Promise<unknown> {
  const data = await request("pluginV2.diagnostics.export", { ...(pluginId ? { pluginId } : {}) });
  if (typeof document !== "undefined" && typeof URL !== "undefined") {
    const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `myagent-plugin-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return data;
}

interface LibraryProps {
  connected: boolean;
  onClose?: () => void;
  children?: React.ReactNode;
  headingActions?: HTMLElement | null;
  onNavigate?: (section: string, tab?: string) => void;
  tabRequest?: { value: string; presetId?: string };
  legacy?: Omit<PluginsHarnessModalProps, "onClose" | "connected">;
}

export function PluginCenter({ children }: React.PropsWithChildren = {}) {
  const { connected, headingActions, onNavigate, tabRequest } = useSettings();
  return <PluginLibrary connected={connected} headingActions={headingActions} onNavigate={onNavigate}
    tabRequest={tabRequest}>{children}</PluginLibrary>;
}

export function PluginLibrary({ connected, onClose, legacy, headingActions, onNavigate, tabRequest, children }: LibraryProps) {
  const { ask, confirmation } = usePluginConfirmation();
  const { lang, t: translate } = useI18n();
  const en = lang === "en";
  const [data, setData] = useState<PluginCatalog>(emptyCatalog);
  const [mcpBlocker, setMcpBlocker] = useState<string | undefined>();
  const [userMcpAuth, setUserMcpAuth] = useState<Record<string, McpAuthStatusView>>({});
  const [userMcpRuntime, setUserMcpRuntime] = useState<Record<string, UserMcpRuntimeStatus>>({});
  const [connectingPresetIds, setConnectingPresetIds] = useState<ReadonlySet<string>>(() => new Set());
  const [installOpen, setInstallOpen] = useState(false);
  // Keep the draft path across dialog mounts, never the source confirmation.
  const [installPath, setInstallPath] = useState("");
  const installPanelId = React.useId();
  const [filter, setFilter] = useState<Category>(tabRequest?.value === "mcp" ? "mcp" : "all");
  const [canRepair, setCanRepair] = useState(false);
  const [repair, setRepair] = useState<Extract<Extension, { type: "user-mcp" }>>();
  const [mcpAvailable, setMcpAvailable] = useState<boolean>();
  const connecting = useRef(new Set<string>());
  const catalogRef = useRef<HTMLElement>(null);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    if (tabRequest?.value === "mcp") setFilter("mcp");
    if (tabRequest?.presetId) {
      const targetPreset = findMainstreamMcpById(tabRequest.presetId);
      if (targetPreset) {
        setFilter("mcp");
        setSelectedId(null);
        setSelectedPreset(targetPreset);
      }
    }
  }, [tabRequest]);
  useEffect(() => {
    if (!headingActions || !catalogRef.current) return;
    const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= 680));
    observer.observe(catalogRef.current);
    return () => observer.disconnect();
  }, [headingActions]);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedPreset, setSelectedPreset] = useState<MainstreamMcpEntry | null>(null);
  const [inspectBusy, setInspectBusy] = useState(false);
  const [inspectResult, setInspectResult] = useState<{ summary: string; tools: string[] } | null>(null);
  const [legacyFallback, setLegacyFallback] = useState(true);
  const [loading, setLoading] = useState(false);
  const [acting, setActing] = useState(false);
  const [scanId, setScanId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [loadError, setLoadError] = useState("");
  const active = useRef(false);
  const generation = useRef(0);
  const busy = loading || acting || !connected;

  const load = useCallback(async () => {
    if (!connected) return;
    const request = ++generation.current;
    setLoading(true);
    try {
      const [list, skills, diagnostic, old, userMcp] = await Promise.allSettled([
        daemonRpc.request<Pick<PluginCatalog, "plugins" | "conflicts">>("pluginV2.list", {}),
        daemonRpc.request<PluginCatalog["skills"]>("skills.list", {}),
        daemonRpc.request<{ kernel?: { harness?: { plugins?: PluginCatalog["builtins"] } } }>("pluginV2.diagnostics.export", { auditLimit: 1 }),
        daemonRpc.request<PluginCatalog["legacy"]>("plugin.list", {}),
        daemonRpc.request<{
          servers?: BotMcpServerConfig[];
          auth?: Record<string, McpAuthStatusView>;
          runtime?: Record<string, UserMcpRuntimeStatus>;
          blocker?: string;
          supportsFigmaSwitch?: boolean;
        }>("user.mcp.list", {})
      ]);
      if (generation.current !== request) return;
      const result = list.status === "fulfilled" && Array.isArray(list.value?.plugins) && Array.isArray(list.value.conflicts)
        ? list.value : undefined;
      const builtin = diagnostic.status === "fulfilled" ? diagnostic.value?.kernel?.harness?.plugins : [];
      const userMcpData = userMcp.status === "fulfilled" ? userMcp.value : undefined;
      setLegacyFallback(old.status !== "fulfilled" || !Array.isArray(old.value));
      setMcpAvailable(Array.isArray(userMcpData?.servers));
      setCanRepair(userMcpData?.supportsFigmaSwitch === true);
      setMcpBlocker(userMcpData?.blocker);
      setUserMcpAuth(userMcpData?.auth ?? {});
      setUserMcpRuntime(userMcpData?.runtime ?? {});
      setData({
        plugins: result?.plugins ?? [], conflicts: result?.conflicts ?? [],
        skills: skills.status === "fulfilled" && Array.isArray(skills.value) ? skills.value : [],
        legacy: old.status === "fulfilled" && Array.isArray(old.value) ? old.value : [],
        builtins: Array.isArray(builtin) ? builtin : [],
        userMcp: Array.isArray(userMcpData?.servers) ? userMcpData.servers : [],
        userMcpAuth: userMcpData?.auth ?? {},
        userMcpRuntime: userMcpData?.runtime ?? {}
      });
      setLoadError(result ? "" : list.status === "rejected" ? String(list.reason) : t("plugins.invalidList"));
    } catch (error) {
      if (generation.current === request) setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      if (generation.current === request) setLoading(false);
    }
  }, [connected]);
  useEffect(() => {
    if (connected) void load();
    else {
      setLoading(false); setData(emptyCatalog); setSelectedId(null); setSelectedPreset(null); setInstallOpen(false);
      setInstallPath("");
      setLoadError(""); setMessage(null); setMcpBlocker(undefined); setUserMcpAuth({}); setUserMcpRuntime({});
      setConnectingPresetIds(new Set()); setMcpAvailable(undefined); setCanRepair(false); setRepair(undefined);
    }
    return () => { generation.current++; };
  }, [connected, load]);
  useEffect(() => {
    if (!connected) return;
    return daemonRpc.onEvent(event => {
      if (event.type === "pluginV2.changed" && event.phase === "scan-progress") return;
      if (event.type === "pluginV2.changed" || event.type === "plugin.installed" ||
          event.type === "plugin.uninstalled" || event.type === "plugin.toggled" || event.type === "permissions.changed") {
        if (!active.current) void load();
      }
    });
  }, [connected, load]);

  const all = useMemo(() => buildCatalog(
    legacyFallback && legacy?.plugins.length && connected ? { ...data, legacy: legacy.plugins } : data, BUILTIN_META
  ), [data, legacy?.plugins, connected, legacyFallback]);
  const results = useMemo(() => searchCatalog(all, query), [all, query]);
  const visible = results.filter(item => matchesCategory(item, filter));
  const entry = all.find(item => item.id === selectedId);
  const selected = entry?.type === "plugin" ? entry.record : null;

  const { configuredMcpIds, userMcpByPreset } = useMemo(() => {
    const ids = new Set<string>();
    const byPreset = new Map<string, BotMcpServerConfig>();
    for (const srv of data.userMcp ?? []) {
      const match = matchMainstreamMcpServer({ name: srv.name, url: srv.url, args: srv.args });
      if (match) {
        ids.add(match.id);
        byPreset.set(match.id, srv);
      }
    }
    for (const p of data.plugins) {
      if (!p.manifest.kinds.includes("mcp-server")) continue;
      const meta = (p.manifest.metadata ?? {}) as Record<string, unknown>;
      const match = matchMainstreamMcpServer({
        name: p.name,
        url: typeof meta.url === "string" ? meta.url : undefined,
        args: Array.isArray(meta.args) ? meta.args.map(String) : undefined,
        packageName: p.source.packageName
      });
      if (match) ids.add(match.id);
    }
    return { configuredMcpIds: ids, userMcpByPreset: byPreset };
  }, [data.userMcp, data.plugins]);

  const matchingMarketCount = useMemo(
    () => (query.trim() ? filterMainstreamMcp(query, "all").length : 0),
    [query]
  );
  const showMcpMarket = filter === "mcp" || (filter === "all" && matchingMarketCount > 0);
  const visiblePresetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of visible) {
      if (item.type === "user-mcp" && item.preset) ids.add(item.preset.id);
    }
    return ids;
  }, [visible]);

  const markPresetConnecting = (presetId: string | undefined, connecting: boolean) => {
    if (!presetId) return;
    setConnectingPresetIds((prev) => {
      const next = new Set(prev);
      if (connecting) next.add(presetId);
      else next.delete(presetId);
      return next;
    });
  };

  const connectUserMcp = async (target: { preset?: MainstreamMcpEntry; server?: BotMcpServerConfig }) => {
    if (!connected || !mcpAvailable || mcpBlocker) return;
    const key = target.preset?.id ?? target.server?.id;
    if (!key || connecting.current.has(key)) return;
    connecting.current.add(key);
    try { await performConnect(target); }
    finally { connecting.current.delete(key); }
  };

  const performConnect = async (target: { preset?: MainstreamMcpEntry; server?: BotMcpServerConfig }) => {
    const preset = target.preset ?? (target.server
      ? matchMainstreamMcpServer({ name: target.server.name, url: target.server.url, args: target.server.args })
      : undefined);
    const server = target.server ?? (preset ? userMcpByPreset.get(preset.id) : undefined);
    if (!server && !preset) return;

    const transport = server?.transport ?? preset!.transport;
    const existingAuth = server ? userMcpAuth[server.id] : undefined;
    const hasMissingRequiredConfig = Boolean(
      preset?.configFields?.some((field) => {
        if (!field.required) return false;
        if (existingAuth?.configKeys?.includes(field.key)) return false;
        if (server?.transport === "stdio" && server.args?.length) {
          if (field.argFlag && server.args.includes(field.argFlag)) return false;
          if (field.argPosition === "append" && server.args.length > (preset.args?.length ?? 0)) return false;
        }
        return true;
      })
    );
    if (hasMissingRequiredConfig && preset) {
      setMessage(null);
      setSelectedId(null);
      setSelectedPreset(preset);
      return;
    }
    if (preset?.authMode === "credentials") {
      const hasCred = transport === "http"
        ? Boolean(existingAuth?.hasBearerToken || existingAuth?.hasOAuthToken)
        : Boolean(existingAuth?.envKeys.length);
      if (!hasCred) {
        setMessage(null);
        setSelectedId(null);
        setSelectedPreset(preset);
        return;
      }
    }

    if (transport === "stdio") {
      const cmdText = server
        ? [server.command, ...(server.args ?? [])].filter(Boolean).join(" ")
        : mcpCatalogTargetText(preset!);
      const label = server?.name ?? (en ? preset!.name : preset!.nameZh);
      const ok = await ask(
        en
          ? `Enable and connect local MCP "${label}"?\n\nCommand: ${cmdText}`
          : `确认启用并自动连接本地 MCP「${label}」？\n\n将执行本机命令：${cmdText}`
      );
      if (ok !== true) return;
    }

    const connectKey = preset?.id ?? server?.id;
    markPresetConnecting(connectKey, true);
    if (server) {
      setUserMcpRuntime((prev) => ({ ...prev, [server.id]: { state: "connecting", updatedAt: Date.now() } }));
    }
    setMessage(null);
    setInspectResult(null);
    try {
      const res = (await requestRpc("user.mcp.connect", {
        ...(server ? { id: server.id } : { presetId: preset!.id }),
        ...(preset ? { presetId: preset.id } : {}),
        ...(transport === "stdio" ? { confirmed: true } : {})
      })) as UserMcpConnectResult;
      if (res.needsCredentials && preset) {
        setSelectedId(null);
        setSelectedPreset(preset);
        return;
      }
      if (!res.connected || res.needsCredentials) throw new Error("连接失败");
      const tools = [...(res.tools ?? [])];
      const count = res.count ?? tools.length;
      const srvName = res.server?.name ?? server?.name ?? (en ? preset!.name : preset!.nameZh);
      const isFigma = preset?.id === "figma-remote" || preset?.id === "figma-desktop";
      const writeHint = !isFigma
        ? ""
        : tools.includes("use_figma")
          ? en ? " · use_figma available" : " · 已支持 use_figma 画布写入"
          : en ? " · read-only" : " · 仅支持读取";
      const summary = `${srvName}${en ? ` · Connected (${count} tools)` : ` · 已自动连接（发现 ${count} 个工具）`}${writeHint}`;
      setInspectResult({ summary, tools });
      setMessage({ tone: "ok", text: summary });
      await Promise.all([load(), legacy?.onRefresh()]);
    } catch (error) {
      await load();
      const issue = mcpIssue(error, en, server ?? preset);
      setMessage(filter === "mcp" && server?.enabled && !selectedId ? null : { tone: "err", text: issue.title + " · " + issue.hint });
    } finally {
      markPresetConnecting(connectKey, false);
    }
  };

  const togglePreset = (preset: MainstreamMcpEntry, enabled: boolean) => {
    if (busy) return;
    const existing = userMcpByPreset.get(preset.id);
    if (enabled) {
      void connectUserMcp({ preset, server: existing });
    } else if (existing) {
      void run(() => requestRpc("user.mcp.save", {
        id: existing.id,
        name: existing.name,
        transport: existing.transport,
        ...(existing.transport === "http" ? { url: existing.url } : { command: existing.command, args: existing.args ?? [] }),
        enabled: false,
        description: existing.description
      }));
    }
  };

  const run = async (action: () => Promise<unknown>, success?: string) => {
    if (!connected || active.current) return;
    active.current = true;
    setActing(true);
    setMessage(null);
    try {
      const changed = await action();
      if (changed === false) return;
      if (success) setMessage({ tone: "ok", text: success });
      await Promise.all([load(), legacy?.onRefresh()]);
    } catch (error) {
      await load();
      setMessage({ tone: "err", text: error instanceof Error ? error.message : String(error) });
    } finally { active.current = false; setActing(false); }
  };

  const toggle = (plugin: PluginRecordView, enabled: boolean) => run(async () => {
    const id = legacyPluginId(plugin);
    if (id) await requestRpc("plugin.toggle", { pluginId: id, enabled });
    else return setPluginEnabledWithConfirmation(plugin, enabled, ask, requestRpc);
  });
  const onToggle = (item: Extension, enabled: boolean) => {
    if (busy || !canToggleExtension(item)) return;
    if (item.categories.includes("mcp") && (mcpAvailable === false || (enabled && mcpBlocker))) return;
    if (item.type === "plugin") void toggle(item.record, enabled);
    else if (item.type === "legacy") void run(() => requestRpc("plugin.toggle", { pluginId: item.record.id, enabled }));
    else if (item.type === "user-mcp") {
      const srv = item.record;
      if (enabled) {
        void connectUserMcp({ server: srv, preset: item.preset });
      } else {
        void run(() => requestRpc("user.mcp.save", {
          id: srv.id,
          name: srv.name,
          transport: srv.transport,
          ...(srv.transport === "http" ? { url: srv.url } : { command: srv.command, args: srv.args ?? [] }),
          enabled: false,
          description: srv.description
        }));
      }
    }
  };
  const remove = (item: Extension) => run(async () => {
    if (item.type === "plugin") {
      const removeRpc: PluginRpcRequest = (method, params) => {
        if (method === "plugin.uninstall" && legacy) return legacy.onUninstallLegacy(String(params?.pluginId));
        return requestRpc(method, params);
      };
      if (!await removePluginWithConfirmation(item.record, ask, removeRpc)) return false;
    } else if (item.type === "legacy") {
      if (await ask(t("plugins.uninstall.confirm", { name: item.name })) !== true) return false;
      if (legacy) await legacy.onUninstallLegacy(item.record.id);
      else await requestRpc("plugin.uninstall", { pluginId: item.record.id });
    } else if (item.type === "user-mcp") {
      if (await ask(t("plugins.uninstall.confirm", { name: item.name })) !== true) return false;
      await requestRpc("user.mcp.delete", { id: item.record.id });
    } else return false;
    setSelectedId(null);
    setInspectResult(null);
  }, t("plugins.uninstalled"));

  const inspectUserMcp = async (srv: BotMcpServerConfig, preset?: MainstreamMcpEntry) => {
    setInspectBusy(true);
    try {
      await connectUserMcp({ server: srv, preset });
    } finally {
      setInspectBusy(false);
    }
  };

  const installed = (id: string | undefined, label: string) => {
    setSelectedId(id ? "plugin:" + id : null);
    setSelectedPreset(null);
    setMessage({ tone: "ok", text: [t("plugins.install.installed"), label].join(" · ") });
    setInstallOpen(false); setInstallPath(""); setFilter("all"); setQuery("");
  };

  const scan = () => run(async () => {
    const id = crypto.randomUUID();
    setScanId(id);
    try {
      const scan = await daemonRpc.request<{ canceled?: boolean; diagnostics?: { severity: string; message: string }[] }>("pluginV2.scan", { scanId: id });
      const failure = scan.diagnostics?.find(d => d.severity === "error");
      if (scan.canceled) setMessage({ tone: "ok", text: t("plugins.scan.canceled") });
      else if (failure) throw new Error(failure.message);
      else setMessage({ tone: "ok", text: en ? "Scan complete." : "扫描完成。" });
    } finally { setScanId(null); }
  });

  const confirmTrust = (plugin: PluginRecordView) => run(async () => {
    if (!plugin.projectPath || await ask(t("plugins.trust.confirm", { name: plugin.name, path: plugin.projectPath })) !== true) return false;
    await daemonRpc.request("pluginV2.trustProject", {
      projectPath: plugin.projectPath,
      trusted: true,
      confirmed: true,
      pluginIds: [plugin.id], fingerprint: plugin.fingerprint
    });
  });

  const setPriority = (plugin: PluginRecordView, priority: number) => run(async () => {
    await daemonRpc.request("pluginV2.setPriority", { pluginId: plugin.id, priority });
  });

  const togglePinned = (plugin: PluginRecordView, pinned: boolean) => run(async () => {
    const skillName = String(plugin.manifest.metadata.skillName ?? plugin.name);
    await daemonRpc.request("pluginV2.setSkillPinned", { pluginId: plugin.id, skillName, pinned });
  });

  const notice = message && <div role={message.tone === "err" ? "alert" : "status"} className="oc-extension-notice">
    <Note tone={message.tone}>{message.text}</Note>
  </div>;
  const installer = <PluginInstall
    path={installPath}
    setPath={setInstallPath}
    busy={busy}
    run={run}
    request={requestRpc}
    installed={installed}
    configuredMcpIds={configuredMcpIds}
    userMcpByPreset={userMcpByPreset}
    userMcpAuth={userMcpAuth}
    userMcpRuntime={userMcpRuntime}
    connectingPresetIds={connectingPresetIds}
    mcpBlocker={mcpBlocker}
    onTogglePreset={togglePreset}
    onUserMcpSaved={() => { void load(); }}
    installLegacy={legacy?.onInstallLegacy ?? (source => requestRpc("plugin.install", { source }))}
  />;
  const toolbar = <div className="oc-extension-heading mcp-toolbar">
      {onClose && <h2>{en ? "Plugins" : "插件"}</h2>}
      <div className="oc-extension-search">
        <Search size={16} />
        <input type="text" role="searchbox" data-plugin-search value={query} autoComplete="off"
          aria-label={t("plugins.searchPlaceholder")} placeholder={t("plugins.searchPlaceholder")} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Escape" && query && !e.nativeEvent.isComposing) {
              e.preventDefault(); e.stopPropagation(); setQuery("");
            }
          }} />
        {query && <button type="button" className="oc-button oc-button--icon" aria-label={en ? "Clear search" : "清除搜索"} onClick={() => setQuery("")}>
          <X size={15} />
        </button>}
      </div>
      {scanId ? <Button disabled={!connected} onClick={() => void daemonRpc.request("pluginV2.cancelScan", { scanId })
        .catch(error => setMessage({ tone: "err", text: String(error) }))}>{t("plugins.scan.cancel")}</Button>
        : <Button onClick={() => void scan()} disabled={busy}>
          <ScanSearch size={15} />{t("plugins.scan")}
        </Button>}
      <Button onClick={() => { setMessage(null); void load(); }} disabled={busy} title={t("common.refresh")}>
        <RefreshCw size={15} className={loading ? "animate-spin" : ""} aria-label={t("common.refresh")} />
      </Button>
      <button type="button" className="oc-button oc-button--primary" data-plugin-add aria-expanded={installOpen}
        aria-haspopup="dialog" aria-controls={installPanelId} disabled={busy}
        onClick={() => { setMessage(null); setInstallOpen(true); }}>
        <Plus size={16} />{t("plugins.install.open")}
      </button>
      {onClose && <button type="button" className="oc-button oc-button--icon" aria-label={translate("common.close")} onClick={onClose}>
        <X size={17} />
      </button>}
  </div>;
  return <section ref={catalogRef} className="oc-extension-catalog" data-plugin-catalog>
    {confirmation}
    {wide && headingActions ? createPortal(toolbar, headingActions) : toolbar}
    <PluginCategories rows={results} selected={filter} onSelect={setFilter} />
    <PluginConflictNote conflicts={data.conflicts} />
    {(showMcpMarket || visible.some(item => item.categories.includes("mcp"))) && mcpBlocker &&
      <McpPolicyNotice blocker={mcpBlocker} navigate={onNavigate}/>}
    {repair && <FigmaConnection item={repair} configured={configuredMcpIds} request={requestRpc}
      onClose={() => setRepair(undefined)} refresh={load} blocked={!!mcpBlocker || !mcpAvailable}/>}
    {filter === "mcp" && (!connected || mcpAvailable === false) && <div role="alert"><Note tone="err">
      {connected ? en ? "Unable to read services. Refresh to retry." : "服务列表读取失败，请刷新后重试。"
        : t("plugins.center.offline")}
    </Note></div>}
    {loadError && <div role="alert"><Note tone="err">{loadError}</Note></div>}
    {!entry && !selectedPreset && !installOpen && notice}
    {filter === "mcp" ? <McpServices query={query} rows={visible} busy={busy || !mcpAvailable} blocked={!!mcpBlocker}
      configured={configuredMcpIds} connecting={connectingPresetIds} supportRepair={canRepair}
      request={requestRpc} onImported={() => { void load(); }}
      onOpen={item => { setMessage(null); setInspectResult(null); setSelectedId(item.id); }}
      onConnect={preset => togglePreset(preset, true)}
      onInspect={preset => { setMessage(null); setInspectResult(null); setSelectedPreset(preset); }}
      onToggle={onToggle} onRepair={row => { setMessage(null); setRepair(row); }}/>
    : visible.length ? (
      <PluginShelf busy={busy} rows={visible} onToggle={onToggle}
        onOpen={item => { setMessage(null); setInspectResult(null); setSelectedPreset(null); setSelectedId(item.id); }} />
    ) : !showMcpMarket ? (
      <div role="status" className="oc-extension-empty">
        <Puzzle size={27} strokeWidth={1.45} />
        {!connected ? t("plugins.center.offline") : busy ? t("plugins.center.loading")
          : filter === "attention" && !query ? (en ? "No issues to review." : "没有待处理的插件。")
          : filter !== "all" || query ? (en ? "No matching plugins." : "没有匹配的插件。") : t("plugins.center.empty")}
        {(!!query || filter !== "all") && <Button onClick={() => { setQuery(""); setFilter("all"); }}>
          {en ? "Show all" : "查看全部"}
        </Button>}
      </div>
    ) : null}
    {showMcpMarket && filter !== "mcp" && (
      <McpMarketSection
        query={query}
        configuredIds={configuredMcpIds}
        hiddenIds={visiblePresetIds}
        userMcpByPreset={userMcpByPreset}
        userMcpAuth={userMcpAuth}
        userMcpRuntime={userMcpRuntime}
        connectingPresetIds={connectingPresetIds}
        busy={busy}
        onToggle={togglePreset}
        onSelect={(preset) => {
          setMessage(null);
          setInspectResult(null);
          setSelectedId(null);
          setSelectedPreset(preset);
        }}
      />
    )}
    {filter === "all" && !query.trim() && children}
    {installOpen ? <ExtensionDialog id={installPanelId} name={t("plugins.install.open")} locked={acting}
      onClose={() => { setMessage(null); setInstallOpen(false); }}>
      {installer}
      {notice}
    </ExtensionDialog> : <div hidden id={installPanelId}>{installer}</div>}
    {selectedPreset && (
      <ExtensionDialog
        name={en ? selectedPreset.name : selectedPreset.nameZh}
        icon={<McpBrandIcon brand={selectedPreset.brand} size={42} />}
        locked={acting}
        onClose={() => { setMessage(null); setSelectedPreset(null); }}
      >
        <McpPresetSetup
          entry={selectedPreset}
          existing={userMcpByPreset.get(selectedPreset.id)}
          initialAuthStatus={userMcpByPreset.get(selectedPreset.id) ? userMcpAuth[userMcpByPreset.get(selectedPreset.id)!.id] : undefined}
          initialRuntime={userMcpByPreset.get(selectedPreset.id) ? userMcpRuntime[userMcpByPreset.get(selectedPreset.id)!.id] : undefined}
          busy={busy}
          blocker={mcpBlocker}
          run={run}
          request={requestRpc}
          onSaved={() => { void load(); }}
          onConnected={() => { void load(); }}
          onToggle={(enabled) => togglePreset(selectedPreset, enabled)}
          onInstalledNpm={(id, label) => installed(id, label)}
        />
        {notice}
      </ExtensionDialog>
    )}
    {entry && <ExtensionDialog item={entry} name={entry.name} locked={acting} onClose={() => { setMessage(null); setInspectResult(null); setSelectedId(null); }}>
      <div className="oc-extension-summary">
        <PluginState status={entry.status} />
        {selected && <span>{pluginRelease(selected)}</span>}
        {entry.type === "legacy" && <span>v{entry.record.version}</span>}
        {entry.type === "user-mcp" && <span className="font-code">{entry.record.transport}</span>}
        {entry.enabled != null && <Switch label={entry.name} checked={entry.enabled} disabled={busy || !canToggleExtension(entry)}
          onChange={enabled => onToggle(entry, enabled)} />}
      </div>
      {entry.description && <p className="oc-extension-desc">{entry.description}</p>}
      {notice}
      {entry.type === "user-mcp" && <>
        {entry.enabled && entry.runtime?.lastError && (
          <div className="mcp-detail-error" role="alert">
            <span>{mcpIssue(entry.runtime.lastError, en, entry.record).hint}</span>
            {canRepair && figmaConnectionKind(entry.record) && <Button disabled={busy || !!mcpBlocker}
              onClick={() => { setSelectedId(null); setRepair(entry); setMessage(null); }}>{en ? "Repair connection" : "修复连接"}</Button>}
          </div>
        )}
        <Row
          label={entry.record.transport === "http" ? "Endpoint URL" : (en ? "Command" : "启动命令")}
          desc={mcpTargetLabel(entry.record)}
        />
        <Row
          label={en ? "Scope" : "生效范围"}
          desc={en ? "Available to Ocira solo chats, tasks, and Bots (each tool call asks for review)."
            : "适用于 Ocira 全局对话、任务与所有 Bot（实际工具调用仍会逐次确认）。"}
        />
        {entry.preset && <Note>{en ? entry.preset.setupHint : entry.preset.setupHintZh}</Note>}
        <div className="mt-3">
          <McpAuthVaultPanel
            transport={entry.record.transport}
            url={entry.record.url}
            serverId={entry.record.id}
            preset={entry.preset}
            initialStatus={userMcpAuth[entry.record.id]}
            request={requestRpc}
            disabled={busy || inspectBusy}
            onStatusChange={(next) => setUserMcpAuth((prev) => ({ ...prev, [entry.record.id]: next }))}
          />
        </div>
        {(inspectResult || (entry.runtime?.state === "connected" && entry.runtime.tools?.length)) && (
          <div className="mt-3 rounded-xl bg-subtle p-3 text-xs text-fg">
            <div role="status" className="font-medium">
              {inspectResult?.summary ?? `${entry.record.name}${en ? ` · Connected (${entry.runtime?.toolCount ?? entry.runtime?.tools?.length ?? 0} tools)` : ` · 已连接（发现 ${entry.runtime?.toolCount ?? entry.runtime?.tools?.length ?? 0} 个工具）`}`}
            </div>
            {!!(inspectResult?.tools ?? entry.runtime?.tools)?.length && (
              <details className="mt-2">
                <summary className="cursor-pointer text-fg-muted">{en ? "Available tools" : "可用工具列表"}</summary>
                <div className="mt-1.5 max-h-36 overflow-auto whitespace-pre-wrap font-code text-[11px] text-fg-muted">
                  {(inspectResult?.tools ?? entry.runtime?.tools ?? []).join("\n")}
                </div>
              </details>
            )}
          </div>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            variant="primary"
            disabled={busy || inspectBusy || Boolean(mcpBlocker)}
            onClick={() => void inspectUserMcp(entry.record, entry.preset)}
          >
            {inspectBusy ? <Loader2 size={13} className="animate-spin" /> : null}
            {entry.record.transport === "http" && entry.preset?.oauthDcr && !userMcpAuth[entry.record.id]?.hasOAuthToken && !userMcpAuth[entry.record.id]?.hasBearerToken
              ? en ? "One-click Browser Sign-in" : "一键浏览器授权并连接"
              : en ? "Connect & Test" : "重新连接并测试"}
          </Button>
          {entry.preset && (
            <Button
              disabled={busy || inspectBusy}
              onClick={() => { setSelectedId(null); setSelectedPreset(entry.preset!); }}
            >
              {en ? "Edit configuration" : "编辑配置"}
            </Button>
          )}
          <Button variant="danger" disabled={busy || inspectBusy} onClick={() => void remove(entry)}>
            <Trash2 size={14} />{en ? "Remove" : "移除服务"}
          </Button>
        </div>
      </>}
      {entry.type === "builtin" && <>
        <Row label={en ? "Service" : "服务"} desc={entry.record.name} />
        <Row label={en ? "Provides" : "提供能力"} desc={entry.record.provides.join(", ") || "core"} />
        {!!entry.record.inject.length && <Row label={en ? "Dependencies" : "服务依赖"} desc={entry.record.inject.join(", ")} />}
      </>}
      {entry.type === "skill" && <>
        <Row label={t("plugins.source")} desc={entry.record.sourceLabel} />
        <Row label="SKILL.md" desc={entry.record.filePath} />
        {entry.record.projectPath && <Row label={en ? "Project" : "所属项目"} desc={entry.record.projectPath} />}
      </>}
      {entry.type === "legacy" && <>
        <Row label={t("plugins.source")} desc={entry.record.source} />
        {!!entry.record.expertIds.length && <Row label={en ? "Experts" : "角色"} desc={entry.record.expertIds.join(", ")} />}
        <Button variant="danger" disabled={busy} onClick={() => void remove(entry)}><Trash2 size={14} />{t("plugins.uninstall")}</Button>
      </>}
      {selected && <>
        <PluginRuntimeError plugin={selected} />
        {!!selected.runtimeState?.toolIds?.length && <details className="settings-fold">
          <summary><ChevronRight size={14} />{en ? "Tools" : "工具"} · {selected.runtimeState.toolIds.length}</summary>
          {selected.runtimeState.toolIds.map(id => <code className="block select-text break-all text-xs" key={id}>{id}</code>)}
        </details>}

        <Row label={t("plugins.source")} desc={pluginOriginLabel(selected.source) || (selected.source.root ?? selected.source.url ?? selected.source.packageName)} />
        {selected.source.origin && (
          <div className="select-text space-y-1 break-all text-[11px] text-fg-muted">
            <div>{selected.source.root}</div>
            <code>{selected.source.origin.integrity}</code>
          </div>
        )}
        {selected.projectPath && (
          <Row label={t("plugins.projectTrust")} desc={selected.projectPath}>
            {selected.trusted ? <ShieldCheck size={15} className="text-green" /> : (
              <Button disabled={busy} onClick={() => void confirmTrust(selected)}>{t("plugins.trustAndReview")}</Button>
            )}
          </Row>
        )}
        {!legacyPluginId(selected) && <Row label={t("plugins.priority")} desc={t("plugins.priorityDesc")}>
          <TextInput
            type="number"
            className="w-24"
            defaultValue={selected.priority}
            disabled={busy}
            aria-label={t("plugins.priority")}
            key={`${selected.id}:${selected.priority}`}
            onBlur={(event) => {
              const field = event.currentTarget;
              const next = Number(field.value);
              if (!field.value.trim() || !Number.isSafeInteger(next)) { field.value = String(selected.priority); return; }
              if (next !== selected.priority) {
                field.value = String(selected.priority);
                void setPriority(selected, next);
              }
            }}
          />
        </Row>}
        {selected.manifest.kinds.includes("skill") && (
          <Row label={t("plugins.pinSkill")} desc={t("plugins.pinSkillDesc")}>
            <Switch
              checked={!!selected.pinnedSkills?.includes(String(selected.manifest.metadata?.skillName ?? selected.name))}
              disabled={busy || !selected.enabled}
              label={t("plugins.pinSkill")}
              onChange={(pinned) => void togglePinned(selected, pinned)}
            />
          </Row>
        )}
        {selected.enabled && selected.manifest.panel && (
          <div className="mt-3"><PluginPanelFrame plugin={selected} /></div>
        )}
        {!!selected.manifest.configSchema?.length && (
          <PluginConfigPanel plugin={selected} request={requestRpc} busy={busy} onSaved={() => { void load(); }} />
        )}
        {selected.manifest.kinds.includes("mcp-server") && (() => {
          const meta = (selected.manifest.metadata ?? {}) as Record<string, unknown>;
          const metaUrl = typeof meta.url === "string" ? meta.url : undefined;
          const matched = matchMainstreamMcpServer({
            name: selected.name,
            url: metaUrl,
            args: Array.isArray(meta.args) ? meta.args.map(String) : undefined,
            packageName: selected.source.packageName
          });
          return (
            <div className="mt-3">
              <McpAuthVaultPanel
                transport={metaUrl ? "http" : "stdio"}
                url={metaUrl}
                pluginId={selected.id}
                preset={matched}
                request={requestRpc}
                disabled={busy}
                onStatusChange={() => { void load(); }}
              />
            </div>
          );
        })()}
        {["node-child", "mcp-stdio"].includes(selected.runtime) && (
          <Row label={t("plugins.isolation")} desc={t("plugins.isolation.desc")} />
        )}
        <Row label={t("plugins.permissions")} desc={selected.manifest.permissions.length
          ? t("plugins.permission.help") : t("plugins.noPermissions")} />
        {selected.manifest.permissions.map(permission => {
          const grant = selected.permissions?.find(g => g.permission === permission.permission &&
            g.manifestFingerprint === selected.fingerprint);
          const allowed = grant?.decision === "allow";
          const status = allowed ? "allowed" : grant?.decision === "deny" ? "denied" : "pending";
          return <Row key={permission.permission} label={permissionText(permission)}
            desc={t("plugins.permission." + status) + (allowed ? " · " + grant.scope : "")}>
            <Button disabled={busy || !selected.trusted} onClick={() => void run(() =>
              decidePluginPermission(selected, permission, allowed ? "deny" : "allow", ask, requestRpc)
            )}>{t(allowed ? "plugins.permission.revoke" : "plugins.permission.grant")}</Button>
          </Row>;
        })}
        {!selected.enabled && highRiskPermissions(selected).length > 0 && (
          <div className="mt-2"><Button disabled={busy || (!selected.trusted && Boolean(selected.projectPath)) || selected.compatibility.status === "incompatible"} onClick={() => void toggle(selected, true)}>{t("plugins.enable.reviewAndApprove")}</Button></div>
        )}
        <PluginDiagnosticNotes plugin={selected} />
        <div className="mt-2 flex flex-wrap gap-2">
          {canRestartPlugin(selected) && <Button disabled={busy} onClick={() => void run(() => daemonRpc.request("pluginV2.restart", { pluginId: selected.id }))}>{t("plugins.restart")}</Button>}
          <Button disabled={busy} onClick={() => void run(
            () => exportPluginDiagnostics(selected.id, requestRpc),
            t("plugins.diagnostics.exported")
          )}>{t("plugins.diagnostics.export")}</Button>
          <Button variant="danger" disabled={busy} onClick={() => void remove(entry)}>
            <Trash2 size={14} />{t("plugins.uninstall")}
          </Button>
        </div>
      </>}
    </ExtensionDialog>}
  </section>;
}
