import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, RefreshCw, Search, ShieldCheck, Puzzle, FolderOpen, PackageOpen, Trash2 } from "lucide-react";
import type { PluginConflict, PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { useI18n } from "../../../lib/i18n";
import { pluginCenterText as t } from "./plugin-center-i18n";
import { PluginPanelFrame } from "../../PluginPanelFrame";
import { useSettings } from "../context";
import { pickFolder, pickPluginZip } from "../../../lib/folder-picker";
import { Button, Card, Note, Row, Select, Switch, TextInput } from "../primitives";

interface PluginListResult {
  plugins: PluginRecordView[];
  conflicts: PluginConflict[];
}

type Filter = "all" | "attention" | "skill" | "mcp" | "provider" | "runtime";

export type PluginRpcRequest = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

const requestRpc: PluginRpcRequest = (method, params) => daemonRpc.request(method, params);

export interface LocalPluginInstallInput {
  sourceType: "folder" | "zip";
  sourcePath: string;
  confirmed: boolean;
}

/** 本地安装的唯一参数入口：确认缺失时在 RPC 前失败，避免 UI 误发安装请求。 */
export async function installLocalPlugin(
  input: LocalPluginInstallInput,
  request: PluginRpcRequest
): Promise<{ scanned?: PluginRecordView[] }> {
  const sourcePath = input.sourcePath.trim();
  if (!sourcePath) throw new Error(t("plugins.install.pathRequired"));
  if (!input.confirmed) throw new Error(t("plugins.install.confirmRequired"));
  return (await request("pluginV2.install", {
    sourceType: input.sourceType,
    sourcePath,
    confirmSource: true,
    confirmPermissions: true
  })) as { scanned?: PluginRecordView[] };
}

export interface NpmPluginInstallInput {
  packageName: string;
  version: string;
  expectedIntegrity: string;
  confirmed: boolean;
}

export async function installNpmPlugin(input: NpmPluginInstallInput, request: PluginRpcRequest): Promise<unknown> {
  const packageName = input.packageName.trim();
  const version = input.version.trim();
  const expectedIntegrity = input.expectedIntegrity.trim();
  if (!packageName || !version || !expectedIntegrity) throw new Error(t("plugins.install.npmRequirements"));
  if (!input.confirmed) throw new Error(t("plugins.install.confirmRequired"));
  return await request("pluginV2.install", {
    sourceType: "npm",
    packageName,
    version,
    expectedIntegrity,
    confirmSource: true,
    confirmPermissions: true
  });
}

const HIGH_RISK_PERMISSIONS = [
  "process.spawn",
  "file.write",
  "computer.use",
  "remote.invoke",
  "worktree.write",
  "env.read"
];

export function highRiskPermissions(plugin: Pick<PluginRecordView, "manifest">) {
  return plugin.manifest.permissions.filter((p) => HIGH_RISK_PERMISSIONS.includes(p.permission));
}

/** 返回 null 表示无需额外确认；否则文案必须包含清单中的真实命令、目录或环境变量。 */
export function buildEnableConfirmation(plugin: Pick<PluginRecordView, "manifest">): string | null {
  const risky = highRiskPermissions(plugin);
  if (risky.length === 0) return null;
  return `${t("plugins.enable.confirm")}\n\n${plugin.manifest.permissions.map((p) =>
    `${p.permission}: ${[p.commands?.join(" "), p.paths?.join(", "), p.hosts?.join(", "), p.envKeys?.join(", ")].filter(Boolean).join(" | ")}`
  ).join("\n")}`;
}

export async function setPluginEnabledWithConfirmation(
  plugin: Pick<PluginRecordView, "id" | "manifest">,
  enabled: boolean,
  confirmRisk: (message: string) => boolean,
  request: PluginRpcRequest
): Promise<boolean> {
  const confirmation = enabled ? buildEnableConfirmation(plugin) : null;
  if (confirmation !== null && !confirmRisk(confirmation)) return false;
  await request("pluginV2.setEnabled", {
    pluginId: plugin.id,
    enabled,
    ...(confirmation !== null ? { approvePermissions: true } : {})
  });
  return true;
}

export function legacyPluginId(plugin: Pick<PluginRecordView, "manifest">): string | undefined {
  const id = plugin.manifest.metadata?.legacyPluginId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

export async function removePluginWithConfirmation(
  plugin: Pick<PluginRecordView, "id" | "name" | "manifest">,
  confirmRemoval: (message: string) => boolean,
  request: PluginRpcRequest
): Promise<boolean> {
  if (!confirmRemoval(t("plugins.uninstall.confirm", { name: plugin.name }))) return false;
  const legacy = legacyPluginId(plugin);
  if (legacy) {
    await request("plugin.uninstall", { pluginId: legacy });
  } else {
    await request("pluginV2.uninstall", { pluginId: plugin.id, deleteFiles: false });
  }
  return true;
}

export function PluginStatusBadge({ plugin }: { plugin: Pick<PluginRecordView, "status" | "runtimeState"> }) {
  return (
    <span className="rounded bg-subtle px-1.5 py-1 text-[10px] text-fg-muted">
      {plugin.status}{plugin.runtimeState?.toolCount ? ` · ${plugin.runtimeState.toolCount} tools` : ""}
    </span>
  );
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
export function canRestartPlugin(plugin: Pick<PluginRecordView, "enabled" | "runtime" | "compatibility">): boolean {
  return plugin.enabled
    && plugin.runtime !== "declarative"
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

const KIND_LABEL: Record<string, string> = {
  skill: "Skill",
  "expert-pack": "Expert",
  "mcp-server": "MCP",
  "model-provider": "Provider",
  tool: "Tool",
  "dsh-plugin": "DSH",
  "ui-panel": "Panel",
  "kernel-extension": "Kernel"
};

/** 统一插件中心：扫描、来源信任、冲突优先级、Skill 固定和权限诊断。 */
export function PluginCenter() {
  useI18n();
  const { connected } = useSettings();
  const [data, setData] = useState<PluginListResult>({ plugins: [], conflicts: [] });
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [acting, setActing] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const active = useRef(false);
  const generation = useRef(0);
  const [sourcePath, setSourcePath] = useState("");
  const [npmName, setNpmName] = useState("");
  const [npmVersion, setNpmVersion] = useState("");
  const [npmIntegrity, setNpmIntegrity] = useState("");
  const [confirmLocal, setConfirmLocal] = useState(false);
  const [confirmNpm, setConfirmNpm] = useState(false);
  const busy = loading || acting;


  const load = useCallback(async () => {
    if (!connected) return;
    const request = ++generation.current;
    setLoading(true);
    try {
      const result = await daemonRpc.request<PluginListResult>("pluginV2.list", {});
      if (generation.current !== request) return;
      setData(result);
      setSelectedId((current) => current && result.plugins.some((p) => p.id === current) ? current : result.plugins[0]?.id ?? null);
    } catch (error) {
      if (generation.current === request) setMessage({ tone: "err", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (generation.current === request) setLoading(false);
    }
  }, [connected]);

  useEffect(() => {
    if (connected) void load();
    else { setLoading(false); setData({ plugins: [], conflicts: [] }); setSelectedId(null); }
    return () => { generation.current++; };
  }, [connected, load]);
  useEffect(() => {
    if (!connected) return;
    return daemonRpc.onEvent((event) => {
      if (event.type === "pluginV2.changed" && event.phase === "scan-progress") return;
      if (event.type === "pluginV2.changed" || event.type === "plugin.installed" || event.type === "plugin.uninstalled" || event.type === "plugin.toggled") {
        if (!active.current) void load();
      }
    });
  }, [connected, load]);

  const visible = useMemo(() => data.plugins.filter((plugin) => {
    if (query && !`${plugin.name} ${plugin.manifestId} ${plugin.description} ${plugin.source.root ?? ""}`.toLowerCase().includes(query.toLowerCase())) return false;
    if (filter === "attention") return !plugin.enabled && (Boolean(plugin.projectPath) || plugin.compatibility.status === "incompatible" || plugin.diagnostics.length > 0);
    if (filter === "skill") return plugin.manifest.kinds.includes("skill");
    if (filter === "mcp") return plugin.manifest.kinds.includes("mcp-server");
    if (filter === "provider") return plugin.manifest.kinds.includes("model-provider");
    if (filter === "runtime") return plugin.runtime !== "declarative";
    return true;
  }), [data.plugins, filter, query]);

  const selected = visible.find((plugin) => plugin.id === selectedId) ?? visible[0] ?? null;
  const pickedFolder = async () => {
    try { const picked = await pickFolder(); if (picked) updatePath(picked); }
    catch (error) { setMessage({ tone: "err", text: error instanceof Error ? error.message : String(error) }); }
  };
  const pickedZip = async () => {
    try { const picked = await pickPluginZip(); if (picked) updatePath(picked); }
    catch (error) { setMessage({ tone: "err", text: error instanceof Error ? error.message : String(error) }); }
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
      await load();
    } catch (error) {
      setMessage({ tone: "err", text: error instanceof Error ? error.message : String(error) });
    } finally { active.current = false; setActing(false); }
  };

  const toggle = (plugin: PluginRecordView, enabled: boolean) => run(async () => {
    const legacy = legacyPluginId(plugin);
    if (legacy) await requestRpc("plugin.toggle", { pluginId: legacy, enabled });
    else return setPluginEnabledWithConfirmation(plugin, enabled, (message) => window.confirm(message), requestRpc);
  });

  const scan = () => run(async () => {
    await daemonRpc.request("pluginV2.scan", {});
  });

  const confirmTrust = (plugin: PluginRecordView) => run(async () => {
    if (!plugin.projectPath || !window.confirm(t("plugins.trust.confirm", { name: plugin.name, path: plugin.projectPath }))) return false;
    await daemonRpc.request("pluginV2.trustProject", {
      projectPath: plugin.projectPath,
      trusted: true,
      confirmed: true,
      pluginIds: [plugin.id]
    });
  });

  const setPriority = (plugin: PluginRecordView, priority: number) => run(async () => {
    await daemonRpc.request("pluginV2.setPriority", { pluginId: plugin.id, priority });
  });

  const togglePinned = (plugin: PluginRecordView, pinned: boolean) => run(async () => {
    const skillName = String(plugin.manifest.metadata.skillName ?? plugin.name);
    await daemonRpc.request("pluginV2.setSkillPinned", { pluginId: plugin.id, skillName, pinned });
  });

  const installLocal = (sourceType: "folder" | "zip") => run(async () => {
    const result = await installLocalPlugin({ sourceType, sourcePath, confirmed: confirmLocal }, requestRpc);
    setSourcePath("");
    setConfirmLocal(false);
    if (result.scanned?.[0]) setSelectedId(result.scanned[0].id);
  }, t("plugins.install.installed"));

  const installNpm = () => run(async () => {
    await installNpmPlugin({
      packageName: npmName,
      version: npmVersion,
      expectedIntegrity: npmIntegrity,
      confirmed: confirmNpm
    }, requestRpc);
    setNpmName(""); setNpmVersion(""); setNpmIntegrity(""); setConfirmNpm(false);
  }, t("plugins.install.installed"));

  const updatePath = (value: string) => { setSourcePath(value); setConfirmLocal(false); };
  const localKind = /\.zip$/iu.test(sourcePath.trim()) ? "zip" : "folder";

  return (
    <Card
      title={t("plugins.center.title")}
      right={
        <div className="flex items-center gap-1.5">
          <Button onClick={() => void scan()} disabled={!connected || busy} busy={acting}>
            <Search size={13} />{t("plugins.scan")}
          </Button>
          <Button onClick={() => { setMessage(null); void load(); }} disabled={!connected || busy} title={t("common.refresh")}>
            <RefreshCw size={13} />
          </Button>
        </div>
      }
    >
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="min-w-48 flex-1"><TextInput value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("plugins.searchPlaceholder")} /></div>
        <Select value={filter} onChange={(value) => setFilter(value as Filter)} options={[
          ["all", t("plugins.filter.all")],
          ["attention", t("plugins.filter.attention")],
          ["skill", "Skill"],
          ["mcp", "MCP"],
          ["provider", "Provider"],
          ["runtime", t("plugins.filter.runtime")]
        ]} />
      </div>

      <PluginConflictNote conflicts={data.conflicts} />

      <details className="mb-4 rounded-lg bg-subtle/60 p-3 text-xs">
        <summary className="cursor-pointer font-medium text-fg">{t("plugins.install.title")}</summary>
        <div className="mt-2 grid gap-2">
          <div className="flex flex-wrap gap-2">
            <div className="min-w-56 flex-1"><TextInput value={sourcePath} disabled={acting} onChange={(e) => updatePath(e.target.value)} placeholder={t("plugins.install.localPath")} /></div>
            <Button disabled={acting} onClick={() => void pickedFolder()}><FolderOpen size={13} />{t("plugins.install.pickFolder")}</Button>
            <Button disabled={acting} onClick={() => void pickedZip()}><PackageOpen size={13} />{t("plugins.install.pickZip")}</Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-[11px] text-fg-muted"><input type="checkbox" checked={confirmLocal} disabled={acting} onChange={(e) => setConfirmLocal(e.target.checked)} />{t("plugins.install.confirmSource")}</label>
            <Button disabled={!connected || busy || !confirmLocal || !sourcePath.trim()}
              onClick={() => void installLocal(localKind)}>{t(`plugins.install.${localKind}`)}</Button>
          </div>
          <div className="grid gap-2 pt-3 md:grid-cols-3">
            <TextInput value={npmName} disabled={acting} onChange={(e) => { setNpmName(e.target.value); setConfirmNpm(false); }} placeholder={t("plugins.install.npmName")} />
            <TextInput value={npmVersion} disabled={acting} onChange={(e) => { setNpmVersion(e.target.value); setConfirmNpm(false); }} placeholder="1.0.0" />
            <TextInput value={npmIntegrity} disabled={acting} onChange={(e) => { setNpmIntegrity(e.target.value); setConfirmNpm(false); }} placeholder="sha512-..." />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-[11px] text-fg-muted"><input type="checkbox" checked={confirmNpm}
              disabled={acting} onChange={(e) => setConfirmNpm(e.target.checked)} />{t("plugins.install.confirmSource")}</label>
            <Button disabled={!connected || busy || !confirmNpm || !npmName.trim() || !npmVersion.trim() || !npmIntegrity.trim()}
              onClick={() => void installNpm()}>{t("plugins.install.npm")}</Button>
          </div>
          <Note>{t("plugins.install.npmNote")}</Note>
        </div>
      </details>

      <div className="grid gap-5 lg:grid-cols-[minmax(240px,1fr)_minmax(260px,1.15fr)]">
        <div className="max-h-[430px] overflow-auto">
          {visible.length === 0 && <div className="py-4 text-xs text-fg-faint">{t(!connected ? "plugins.center.offline" : busy ? "plugins.center.loading" : "plugins.center.empty")}</div>}
          {visible.map((plugin) => (
            <div key={plugin.id} className={`flex w-full items-center gap-2 rounded-lg p-2 hover:bg-hover ${selected?.id === plugin.id ? "bg-active" : ""}`}>
              <button type="button" aria-pressed={selected?.id === plugin.id} onClick={() => setSelectedId(plugin.id)}
                className="flex min-w-0 flex-1 items-start gap-2 text-left">
                <Puzzle size={15} className="mt-0.5 shrink-0 text-fg-muted" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-xs font-medium text-fg">
                    <span className="truncate">{plugin.name}</span>
                    <span className="shrink-0 rounded bg-subtle px-1 py-0.5 text-[9px] text-fg-muted">{plugin.manifest.kinds.map((k) => KIND_LABEL[k] ?? k).join("/")}</span>
                  </span>
                  <span className="mt-0.5 block truncate text-[10.5px] text-fg-faint">{plugin.source.root ?? plugin.source.packageName ?? plugin.id}</span>
                  {plugin.projectPath && !plugin.trusted && <span className="mt-1 flex items-center gap-1 text-[10px] text-amber"><AlertTriangle size={10} />{t("plugins.untrusted")}</span>}
                  {plugin.compatibility.status === "incompatible" && <span className="mt-1 block text-[10px] text-red">{t("plugins.incompatible")}</span>}
                </span>
              </button>
              <Switch
                checked={plugin.enabled}
                disabled={!connected || busy || (!plugin.enabled && ((!plugin.trusted && Boolean(plugin.projectPath)) || plugin.compatibility.status === "incompatible"))}
                label={plugin.name}
                onChange={(enabled) => void toggle(plugin, enabled)}
              />
            </div>
          ))}
        </div>

        <div className="py-1">
          {!selected ? <div className="text-xs text-fg-faint">{t("plugins.selectHint")}</div> : (
            <>
              <div className="mb-2 flex items-start justify-between gap-2">
                <div>
                  <div className="text-sm font-semibold text-fg">{selected.name} <span className="text-[10px] font-normal text-fg-faint">v{selected.version}</span></div>
                  <div className="mt-1 text-[11px] leading-relaxed text-fg-muted">{selected.description || t("plugins.noDescription")}</div>
                </div>
                <PluginStatusBadge plugin={selected} />
              </div>
              <PluginRuntimeError plugin={selected} />

              <Row label={t("plugins.source")} desc={selected.source.root ?? selected.source.url ?? selected.source.packageName} />
              {selected.projectPath && (
                <Row label={t("plugins.projectTrust")} desc={selected.projectPath}>
                  {selected.trusted ? <ShieldCheck size={15} className="text-green" /> : (
                    <Button disabled={!connected || busy} onClick={() => void confirmTrust(selected)}>{t("plugins.trustAndReview")}</Button>
                  )}
                </Row>
              )}
              {!legacyPluginId(selected) && <Row label={t("plugins.priority")} desc={t("plugins.priorityDesc")}>
                <TextInput
                  type="number"
                  className="w-24"
                  defaultValue={selected.priority}
                  disabled={!connected || busy}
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
                    checked={selected.pinnedSkills.includes(String(selected.manifest.metadata.skillName ?? selected.name))}
                    disabled={!connected || busy || !selected.enabled}
                    label={t("plugins.pinSkill")}
                    onChange={(pinned) => void togglePinned(selected, pinned)}
                  />
                </Row>
              )}
              {selected.enabled && selected.manifest.panel && (
                <div className="mt-3"><PluginPanelFrame plugin={selected} /></div>
              )}
              <Row
                label={t("plugins.permissions")}
                desc={selected.manifest.permissions.length
                  ? selected.manifest.permissions.map((p) => `${p.permission}${p.commands?.length ? `: ${p.commands.join(" ")}` : ""}${p.paths?.length ? `: ${p.paths.join(",")}` : ""}${p.hosts?.length ? `: ${p.hosts.join(",")}` : ""}`).join("\n")
                  : t("plugins.noPermissions")}
              />
              {!selected.enabled && highRiskPermissions(selected).length > 0 && (
                <div className="mt-2"><Button disabled={!connected || busy || (!selected.trusted && Boolean(selected.projectPath)) || selected.compatibility.status === "incompatible"} onClick={() => void toggle(selected, true)}>{t("plugins.enable.reviewAndApprove")}</Button></div>
              )}
              <PluginDiagnosticNotes plugin={selected} />
              <div className="mt-2 flex flex-wrap gap-2">
                {canRestartPlugin(selected) && <Button disabled={!connected || busy} onClick={() => void run(() => daemonRpc.request("pluginV2.restart", { pluginId: selected.id }))}>{t("plugins.restart")}</Button>}
                <Button disabled={!connected || busy} onClick={() => void run(
                  () => exportPluginDiagnostics(selected.id, requestRpc),
                  t("plugins.diagnostics.exported")
                )}>{t("plugins.diagnostics.export")}</Button>
                <Button variant="danger" disabled={!connected || busy} onClick={() =>
                  void run(() => removePluginWithConfirmation(selected, (text) => window.confirm(text), requestRpc), t("plugins.uninstalled"))
                }><Trash2 size={13} />{t("plugins.uninstall")}</Button>
              </div>
            </>
          )}
        </div>
      </div>
      {message && <div role={message.tone === "err" ? "alert" : "status"}><Note tone={message.tone}>{message.text}</Note></div>}
    </Card>
  );
}
