import {
  matchMainstreamMcpServer,
  type BotMcpServerConfig,
  type LocalSkillView,
  type MainstreamMcpEntry,
  type McpAuthStatusView,
  type PluginInfo,
  type UserMcpRuntimeStatus
} from "@myagent/protocol-sdk";
import type { PluginConflict, PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { legacyPluginId, pluginOriginLabel } from "./plugin-actions";

export interface BuiltinExtension {
  name: string;
  status: string;
  provides: string[];
  inject: string[];
}
export interface PluginCatalog {
  plugins: PluginRecordView[];
  conflicts: PluginConflict[];
  skills: LocalSkillView[];
  builtins: BuiltinExtension[];
  legacy: PluginInfo[];
  userMcp?: BotMcpServerConfig[];
  userMcpAuth?: Record<string, McpAuthStatusView>;
  userMcpRuntime?: Record<string, UserMcpRuntimeStatus>;
}
export const emptyCatalog: PluginCatalog = {
  plugins: [],
  conflicts: [],
  skills: [],
  builtins: [],
  legacy: [],
  userMcp: [],
  userMcpAuth: {},
  userMcpRuntime: {}
};

export const categories = ["all", "skill", "mcp", "provider", "runtime", "builtin", "attention"] as const;
export type Category = typeof categories[number];
export type ExtensionStatus = PluginRecordView["status"] | "local" | "review" | "untrusted" | "inactive" | "connecting" | "disconnected";
type Entry = {
  id: string;
  name: string;
  description: string;
  kind: string;
  search: string;
  status: ExtensionStatus;
  categories: Category[];
  enabled?: boolean;
};
export type Extension = Entry & (
  | { type: "plugin"; record: PluginRecordView }
  | { type: "legacy"; record: PluginInfo }
  | { type: "skill"; record: LocalSkillView }
  | { type: "builtin"; record: BuiltinExtension }
  | {
      type: "user-mcp";
      record: BotMcpServerConfig;
      preset?: MainstreamMcpEntry;
      auth?: McpAuthStatusView;
      runtime?: UserMcpRuntimeStatus;
    }
);

export function userMcpExtensionStatus(
  server: Pick<BotMcpServerConfig, "enabled" | "transport">,
  preset?: MainstreamMcpEntry,
  runtime?: UserMcpRuntimeStatus,
  auth?: McpAuthStatusView
): ExtensionStatus {
  if (runtime?.state === "connecting") return "connecting";
  if (!server.enabled) return "disabled";
  if (runtime?.state === "error") return "error";
  if (runtime?.state === "connected") return "running";
  if (auth && preset?.authMode === "oauth" && !auth.hasOAuthToken && !auth.hasBearerToken) {
    return "awaiting-approval";
  }
  if (auth && preset?.authMode === "credentials") {
    const hasCred = server.transport === "http"
      ? auth.hasBearerToken || auth.hasOAuthToken
      : auth.envKeys.length > 0;
    if (!hasCred) return "awaiting-approval";
  }
  return "enabled";
}

export function pluginStatus(plugin: PluginRecordView, conflict = false): ExtensionStatus {
  if (plugin.compatibility.status === "incompatible" || plugin.status === "incompatible") return "incompatible";
  if (plugin.runtimeState?.status === "error" || plugin.runtimeState?.lastError || plugin.status === "error"
    || plugin.diagnostics.some(d => d.severity === "error")) return "error";
  if (plugin.projectPath && !plugin.trusted) return "untrusted";
  if (plugin.status === "awaiting-approval" || plugin.runtimeState?.status === "awaiting-approval") return "awaiting-approval";
  if (conflict || plugin.compatibility.status === "partial" || plugin.diagnostics.some(d => d.severity !== "info")) return "review";
  if (!plugin.enabled && plugin.status !== "discovered" && plugin.status !== "installed") return "disabled";
  return plugin.runtimeState?.status ?? plugin.status;
}

export function matchesCategory(item: Extension, category: Category) {
  return category === "all" || item.categories.includes(category);
}

export function searchCatalog(rows: Extension[], query: string) {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return rows;
  return rows.filter(item => {
    const text = [item.name, item.description, item.kind, item.search, ...item.categories].join(" ").toLowerCase();
    return tokens.every(token => text.includes(token));
  });
}

/** A package may expose multiple capabilities. Keep its identity when switching tabs,
 * and keep same-named skills from independent project directories separate. */
export function buildCatalog(data: PluginCatalog, builtinTitles: Record<string, { title: string; desc: string }>): Extension[] {
  const legacy = new Set<string>();
  const skillFiles = new Set<string>();
  const skillNames = new Set<string>();
  const plugins = new Map(data.plugins.map(item => [item.id, item]));
  const conflicts = new Set(data.conflicts.filter(c => c.resolution === "unresolved").flatMap(c => c.pluginIds));
  const rows: Extension[] = [];
  for (const p of data.plugins) {
    const legacyId = legacyPluginId(p);
    if (legacyId) legacy.add(legacyId);
    const kinds = p.manifest.kinds;
    const status = pluginStatus(p, conflicts.has(p.id));
    const tags: Category[] = [];
    if (kinds.includes("skill")) {
      tags.push("skill");
      const name = String(p.manifest.metadata?.skillName ?? p.name);
      skillNames.add(p.id + "/" + name);
      if (p.source.root) skillFiles.add(p.source.root.replace(/[/\\]$/, "") + "/" + name);
    }
    if (kinds.includes("mcp-server")) tags.push("mcp");
    if (kinds.includes("model-provider")) tags.push("provider");
    if (p.runtime !== "declarative") tags.push("runtime");
    if (["untrusted", "error", "incompatible", "awaiting-approval", "review"].includes(status)) tags.push("attention");
    rows.push({ id: "plugin:" + p.id, type: "plugin", record: p, categories: tags,
      name: p.name, description: p.description, kind: kinds.join(" · "), status, enabled: p.enabled,
      search: [p.manifestId, p.source.root, p.source.packageName, p.projectPath, p.manifest.metadata?.skillName,
        pluginOriginLabel(p.source), p.runtime, p.runtimeState?.toolIds?.join(" ")].join(" ") });
  }
  for (const srv of data.userMcp ?? []) {
    const preset = matchMainstreamMcpServer({ name: srv.name, url: srv.url, args: srv.args });
    const auth = data.userMcpAuth?.[srv.id];
    const runtime = data.userMcpRuntime?.[srv.id];
    const status = userMcpExtensionStatus(srv, preset, runtime, auth);
    const tags: Category[] = status === "error" ? ["mcp", "attention"] : ["mcp"];
    rows.push({
      id: "user-mcp:" + srv.id,
      type: "user-mcp",
      record: srv,
      preset,
      auth,
      runtime,
      categories: tags,
      name: srv.name,
      description: srv.description || preset?.descriptionZh || srv.url || [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" "),
      kind: "mcp-server",
      status,
      enabled: srv.enabled,
      search: [
        srv.name,
        srv.transport,
        srv.url,
        srv.command,
        ...(srv.args ?? []),
        preset?.id,
        preset?.nameZh,
        preset?.vendor,
        ...(preset?.keywords ?? [])
      ].filter(Boolean).join(" ")
    });
  }
  for (const item of data.skills) {
    if ((item.pluginId && skillNames.has(item.pluginId + "/" + item.name)) ||
      skillFiles.has(item.rootDir.replace(/[/\\]$/, "") + "/" + item.name) || skillFiles.has(item.filePath + "/" + item.name)) continue;
    const key = item.filePath || item.id;
    if (skillFiles.has(key)) continue;
    skillFiles.add(key);
    const parent = item.pluginId ? plugins.get(item.pluginId) : undefined;
    rows.push({ id: "skill:" + item.id, type: "skill", record: item, categories: ["skill"],
      name: "/" + item.name, description: item.description, kind: "skill", status: parent ? pluginStatus(parent) : "local",
      search: [item.source, item.sourceLabel, item.filePath, item.projectPath].join(" ") });
  }
  for (const item of data.legacy) {
    if (legacy.has(item.id)) continue;
    rows.push({ id: "legacy:" + item.id, type: "legacy", record: item, categories: [],
      name: item.name, description: item.description, kind: "expert-pack", enabled: item.enabled,
      status: item.enabled ? "enabled" : "disabled", search: [item.source, ...item.expertIds].join(" ") });
  }
  for (const item of data.builtins) {
    const meta = builtinTitles[item.name];
    const state = item.status.toLowerCase();
    const status = state === "error" || state === "failed" ? "error"
      : state === "active" || state === "running" || state === "ready" ? "running"
      : state === "pending" ? "review" : "inactive";
    rows.push({ id: "builtin:" + item.name, type: "builtin", record: item, categories: status === "error" || status === "review" ? ["builtin", "attention"] : ["builtin"],
      name: meta?.title ?? item.name, description: meta?.desc ?? item.provides.join(", "), kind: "builtin", status,
      search: [item.name, ...item.provides, ...item.inject].join(" ") });
  }
  return rows;
}
