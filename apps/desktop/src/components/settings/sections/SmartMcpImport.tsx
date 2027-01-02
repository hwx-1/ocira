import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  ClipboardPaste,
  Download,
  FolderOpen,
  Globe,
  KeyRound,
  Loader2,
  Radar,
  RefreshCw,
  Search,
  Sparkles
} from "lucide-react";
import {
  parseSmartMcpInput,
  type BotMcpServerConfig,
  type McpAuthStatusView,
  type McpEndpointProbeResult
} from "@myagent/protocol-sdk";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { canPickFolder, pickFolder } from "../../../lib/folder-picker";
import { useI18n } from "../../../lib/i18n";
import { ChoiceCheck } from "../../Controls";
import { McpBrandIcon } from "../../McpIcon";
import { Button, Note, Switch } from "../primitives";
import type { PluginRpcRequest } from "./plugin-actions";

const fieldClass = "oc-field w-full px-3 py-2 text-[13px] text-fg";

interface DiscoveredExternalMcpItem {
  id: string;
  agentId: string;
  agentLabel: string;
  configPath: string;
  projectSelection?: string;
  name: string;
  transport: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
  envKeys: string[];
  headerKeys: string[];
  matchedPresetId?: string;
  alreadyConfigured: boolean;
}

interface OfficialMcpRegistryItem {
  id: string;
  name: string;
  description: string;
  version?: string;
  repositoryUrl?: string;
  transport: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
  envKeys: string[];
  source: "official-registry" | "catalog";
  matchedPresetId?: string;
}

function formatLabel(format: string, en: boolean): string {
  const map: Record<string, [string, string]> = {
    json: ["JSON 配置", "JSON Config"],
    toml: ["Codex TOML", "Codex TOML"],
    "codex-cli": ["Codex CLI 命令", "Codex CLI"],
    "claude-cli": ["Claude CLI 命令", "Claude CLI"],
    "stdio-cli": ["本地命令 (npx/uvx)", "CLI Command"],
    url: ["MCP 远程地址", "MCP Endpoint URL"],
    deeplink: ["编辑器深链", "Deep Link"]
  };
  return map[format]?.[en ? 1 : 0] ?? format;
}

function probeBadgeText(probe: McpEndpointProbeResult, en: boolean): string {
  if (!probe.reachable) return en ? "Endpoint unreachable" : "端点暂不可达";
  const transportText = probe.transport === "sse" ? "Legacy SSE" : "Streamable HTTP";
  const authText =
    probe.authMode === "oauth-cimd"
      ? "OAuth 2.1 (CIMD)"
      : probe.authMode === "oauth-dcr"
        ? en ? "OAuth 2.1 auto-login" : "OAuth 自动登录"
        : probe.authMode === "none"
          ? en ? "No auth required" : "免密直连"
          : en ? "Token / Header auth" : "需凭证或请求头";
  return `${transportText} · ${authText}`;
}

export function SmartMcpImportBox({
  request,
  botId,
  busy = false,
  initialValue,
  onImported
}: {
  request: PluginRpcRequest;
  botId?: string;
  busy?: boolean;
  initialValue?: string;
  onImported?: (servers: BotMcpServerConfig[]) => void;
}) {
  const en = useI18n().lang === "en";
  const [raw, setRaw] = useState(initialValue ?? "");
  const [confirmedStdio, setConfirmedStdio] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<McpEndpointProbeResult | null>(null);
  const [committing, setCommitting] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    if (initialValue !== undefined) setRaw(initialValue);
  }, [initialValue]);

  const localParsed = useMemo(() => parseSmartMcpInput(raw), [raw]);
  const hasStdio = Boolean(localParsed?.servers.some((s) => s.transport === "stdio"));
  const singleHttpUrl =
    localParsed?.servers.length === 1 && localParsed.servers[0].transport === "http"
      ? localParsed.servers[0].url
      : undefined;

  useEffect(() => {
    setProbe(null);
    setConfirmedStdio(false);
    setFeedback(null);
  }, [raw]);

  const runProbe = async () => {
    if (!singleHttpUrl) return;
    setProbing(true);
    setFeedback(null);
    try {
      const res = (await request("mcp.probe", { url: singleHttpUrl })) as McpEndpointProbeResult;
      setProbe(res);
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setProbing(false);
    }
  };

  const commit = async (autoConnect: boolean) => {
    if (!localParsed?.servers.length) return;
    if (hasStdio && !confirmedStdio) return;
    setCommitting(true);
    setFeedback(null);
    try {
      const res = (await request("mcp.import.commit", {
        input: raw,
        ...(botId ? { botId } : {}),
        ...(hasStdio ? { confirmed: true } : {})
      })) as { servers?: BotMcpServerConfig[]; importedSecrets?: number };
      const saved = res.servers ?? [];
      let connectNote = "";
      if (autoConnect && !botId && saved.length === 1) {
        try {
          const conn = (await request("user.mcp.connect", {
            id: saved[0].id,
            ...(saved[0].transport === "stdio" ? { confirmed: true } : {})
          })) as { connected?: boolean; count?: number; needsCredentials?: boolean };
          if (conn.connected) {
            connectNote = en
              ? ` · Connected (${conn.count ?? 0} tools)`
              : ` · 已自动连接（发现 ${conn.count ?? 0} 个工具）`;
          } else if (conn.needsCredentials) {
            connectNote = en ? " · Saved (enter token to connect)" : " · 已保存（补充凭证即可连接）";
          }
        } catch (err) {
          connectNote = en
            ? ` · Saved (connect failed: ${err instanceof Error ? err.message : String(err)})`
            : ` · 已保存（自动连接失败：${err instanceof Error ? err.message : String(err)}）`;
        }
      }
      const secretNote = res.importedSecrets
        ? en
          ? ` · ${res.importedSecrets} secret(s) stored in 0600 vault`
          : ` · ${res.importedSecrets} 项密钥已自动存入本机 0600 安全库`
        : "";
      setFeedback({
        tone: "ok",
        text:
          (en ? `Imported ${saved.length} MCP server(s)` : `已成功导入 ${saved.length} 个 MCP 服务`) +
          secretNote +
          connectNote
      });
      setRaw("");
      onImported?.(saved);
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setCommitting(false);
    }
  };

  return (
    <div className="space-y-2.5 rounded-xl bg-subtle p-3 text-xs" data-smart-mcp-import>
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-fg">
          <ClipboardPaste size={13} />
          {en ? "Zero-param Smart Paste Import" : "零参数智能粘贴导入"}
        </span>
        {localParsed && (
          <span className="oc-mcp-badge" data-tone="oauth">
            <Sparkles size={11} />
            {formatLabel(localParsed.format, en)} · {localParsed.servers.length}
          </span>
        )}
      </div>

      <textarea
        rows={3}
        className={fieldClass + " resize-y font-code text-xs"}
        disabled={busy || committing}
        value={raw}
        onChange={(e) => setRaw(e.target.value)}
        aria-label={en ? "Paste MCP URL, JSON, Codex TOML, or CLI command" : "粘贴 MCP URL、JSON、Codex TOML 或启动命令"}
        placeholder={
          en
            ? "Paste anything: https://mcp.linear.app/mcp · mcp.json · Codex config.toml · claude mcp add · npx -y @modelcontextprotocol/server-..."
            : "直接粘贴任意格式：MCP URL、mcp.json、Codex config.toml、codex/claude mcp add、npx/uvx 命令或深链，自动识别协议与凭据…"
        }
      />

      {localParsed && localParsed.servers.length > 0 && (
        <div className="space-y-2 rounded-lg bg-surface p-2.5">
          {localParsed.servers.map((srv, idx) => {
            const secretCount =
              (srv.inlineSecrets?.bearerToken ? 1 : 0) +
              Object.keys(srv.inlineSecrets?.headers ?? {}).length +
              Object.keys(srv.inlineSecrets?.env ?? {}).length;
            return (
              <div key={`${srv.name}-${idx}`} className="flex items-start gap-2.5">
                <McpBrandIcon id={srv.matchedPresetId} name={srv.name} url={srv.url} args={srv.args} size={28} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <strong className="text-fg">{srv.name}</strong>
                    <span className="oc-mcp-badge" data-tone="local">{srv.transport}</span>
                    {secretCount > 0 && (
                      <span className="oc-mcp-badge" data-tone="connected">
                        <KeyRound size={10} />
                        {en ? `${secretCount} secret(s) → 0600 vault` : `${secretCount} 项密钥将加密存入 0600 库`}
                      </span>
                    )}
                    {srv.bearerTokenEnvVar && (
                      <span className="oc-mcp-badge" data-tone="free">env: {srv.bearerTokenEnvVar}</span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate font-code text-[11px] text-fg-muted">
                    {srv.url ?? [srv.command, ...(srv.args ?? [])].join(" ")}
                  </div>
                </div>
              </div>
            );
          })}

          {probe && (
            <div className="flex items-center gap-1.5 text-[11px] text-fg-muted">
              <Radar size={12} />
              <span>{probeBadgeText(probe, en)}</span>
              {probe.detail && <span className="truncate opacity-80">· {probe.detail}</span>}
            </div>
          )}

          {hasStdio && (
            <label className="flex items-center gap-2 pt-1 text-[11.5px] text-fg-muted">
              <ChoiceCheck checked={confirmedStdio} disabled={busy || committing} onChange={setConfirmedStdio} />
              {en ? "I trust and allow running the local MCP command(s) above" : "确认信任并允许启动上述本机 MCP 命令"}
            </label>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {singleHttpUrl && (
              <Button disabled={busy || probing || committing} onClick={() => void runProbe()}>
                {probing ? <Loader2 size={12} className="animate-spin" /> : <Radar size={12} />}
                {en ? "Probe endpoint" : "自动探测能力"}
              </Button>
            )}
            <Button
              variant="primary"
              disabled={busy || committing || (hasStdio && !confirmedStdio)}
              onClick={() => void commit(true)}
            >
              {committing ? <Loader2 size={12} className="animate-spin" /> : null}
              {!botId && localParsed.servers.length === 1
                ? en ? "Import & Auto-Connect" : "保存并自动连接"
                : en ? `Import ${localParsed.servers.length} server(s)` : `一键导入 (${localParsed.servers.length})`}
            </Button>
          </div>
        </div>
      )}

      {raw.trim() && !localParsed && (
        <div className="text-[11px] text-fg-muted">
          {en ? "Format not recognized yet — paste a URL, JSON, TOML, or npx/uvx/claude/codex command." : "暂未识别为 MCP 配置，支持粘贴 URL、JSON、Codex TOML、npx/uvx 或 claude/codex mcp add 命令。"}
        </div>
      )}

      {feedback && (
        <div role={feedback.tone === "err" ? "alert" : "status"}>
          <Note tone={feedback.tone}>{feedback.text}</Note>
        </div>
      )}
    </div>
  );
}

export function ExternalMcpImportSection({
  request,
  botId,
  busy = false,
  onImported
}: {
  request: PluginRpcRequest;
  botId?: string;
  busy?: boolean;
  onImported?: () => void;
}) {
  const en = useI18n().lang === "en";
  const [scanning, setScanning] = useState(false);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [items, setItems] = useState<DiscoveredExternalMcpItem[] | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  const discover = useCallback(async () => {
    setScanning(true);
    setFeedback(null);
    try {
      const res = (await request("mcp.external.discover", botId ? { botId } : {})) as {
        items?: DiscoveredExternalMcpItem[];
      };
      setItems(res.items ?? []);
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setScanning(false);
    }
  }, [request, botId]);

  const importList = async (targets: DiscoveredExternalMcpItem[], key: string) => {
    if (!targets.length) return;
    setImportingId(key);
    setFeedback(null);
    try {
      const res = (await request("mcp.external.import", {
        ...(botId ? { botId } : {}),
        items: targets.map((item) => ({
          configPath: item.configPath,
          serverName: item.name,
          ...(item.projectSelection ? { projectSelection: item.projectSelection } : {})
        }))
      })) as { imported?: Array<{ migratedSecrets?: number }>; errors?: Array<{ serverName: string; error: string }> };
      const count = res.imported?.length ?? 0;
      const secrets = (res.imported ?? []).reduce((sum, r) => sum + (r.migratedSecrets ?? 0), 0);
      const errCount = res.errors?.length ?? 0;
      setFeedback({
        tone: errCount && !count ? "err" : "ok",
        text:
          (en ? `Imported ${count} server(s)` : `已导入 ${count} 个 MCP 服务`) +
          (secrets ? (en ? ` · ${secrets} secret(s) migrated to 0600 vault` : ` · ${secrets} 项密钥安全迁移至 0600 库`) : "") +
          (errCount ? (en ? ` · ${errCount} failed` : ` · ${errCount} 个失败`) : "")
      });
      await discover();
      onImported?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setImportingId(null);
    }
  };

  const unconfigured = (items ?? []).filter((item) => !item.alreadyConfigured);

  return (
    <div className="space-y-2.5 rounded-xl bg-subtle p-3 text-xs" data-external-mcp-sync>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="font-medium text-fg">
            {en ? "1-Click Sync from Other AI Editors" : "从其他 AI 编辑器一键同步 MCP"}
          </div>
          <div className="text-[11px] text-fg-muted">
            {en
              ? "Read-only scan of Codex, Cursor, Claude Code/Desktop, Antigravity, Windsurf, VS Code & Trae"
              : "只读发现本机 Codex、Cursor、Claude、Antigravity、Windsurf、VS Code、Trae 已配置的 MCP（密钥自动转入 0600 安全库）"}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {unconfigured.length > 1 && (
            <Button
              variant="primary"
              disabled={busy || scanning || Boolean(importingId)}
              onClick={() => void importList(unconfigured, "__all__")}
            >
              {importingId === "__all__" ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
              {en ? `Import all (${unconfigured.length})` : `一键导入全部 (${unconfigured.length})`}
            </Button>
          )}
          <Button disabled={busy || scanning || Boolean(importingId)} onClick={() => void discover()}>
            {scanning ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            {items === null
              ? en ? "Scan editors" : "发现外部 MCP"
              : en ? "Rescan" : "重新发现"}
          </Button>
        </div>
      </div>

      {items !== null && items.length === 0 && (
        <div className="text-[11px] text-fg-muted" role="status">
          {en ? "No external editor MCP configurations found on this machine." : "暂未在本机其他 AI 编辑器中发现 MCP 配置。"}
        </div>
      )}

      {items && items.length > 0 && (
        <ul className="space-y-1.5">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex items-center gap-2.5 rounded-lg bg-surface px-2.5 py-2"
            >
              <McpBrandIcon id={item.matchedPresetId} name={item.name} url={item.url} args={item.args} size={26} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <strong className="truncate text-fg">{item.name}</strong>
                  <span className="oc-mcp-badge" data-tone="oauth">{item.agentLabel}</span>
                  <span className="oc-mcp-badge" data-tone="local">{item.transport}</span>
                  {(item.envKeys.length > 0 || item.headerKeys.length > 0) && (
                    <span className="oc-mcp-badge" data-tone="free">
                      {en ? "Has credentials" : "含凭证配置"}
                    </span>
                  )}
                </div>
                <div className="truncate font-code text-[11px] text-fg-muted">
                  {item.url ?? [item.command, ...(item.args ?? [])].join(" ")}
                </div>
              </div>
              {item.alreadyConfigured ? (
                <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-fg-muted">
                  <Check size={12} />
                  {en ? "Added" : "已存在"}
                </span>
              ) : (
                <Button
                  disabled={busy || Boolean(importingId)}
                  onClick={() => void importList([item], item.id)}
                >
                  {importingId === item.id ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                  {en ? "Import" : "导入"}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {feedback && (
        <div role={feedback.tone === "err" ? "alert" : "status"}>
          <Note tone={feedback.tone}>{feedback.text}</Note>
        </div>
      )}
    </div>
  );
}

export function OfficialMcpRegistrySearch({
  request,
  busy = false,
  onImported
}: {
  request: PluginRpcRequest;
  busy?: boolean;
  onImported?: () => void;
}) {
  const en = useI18n().lang === "en";
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [results, setResults] = useState<{ source?: string; items: OfficialMcpRegistryItem[]; warning?: string } | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  const search = async () => {
    setSearching(true);
    setFeedback(null);
    try {
      const res = (await request("mcp.registry.search", { query: query.trim(), limit: 12 })) as {
        source: string;
        items: OfficialMcpRegistryItem[];
        warning?: string;
      };
      setResults(res);
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSearching(false);
    }
  };

  const addRegistryItem = async (item: OfficialMcpRegistryItem) => {
    setAddingId(item.id);
    setFeedback(null);
    try {
      await request("user.mcp.save", {
        name: item.name,
        transport: item.transport,
        ...(item.transport === "http" ? { url: item.url } : { command: item.command, args: item.args ?? [] }),
        enabled: true,
        description: item.description,
        sourceKind: "catalog"
      });
      setFeedback({
        tone: "ok",
        text: en ? `Added ${item.name} from MCP Registry.` : `已从官方 MCP Registry 添加 ${item.name}。`
      });
      onImported?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setAddingId(null);
    }
  };

  return (
    <div className="space-y-2.5 rounded-xl bg-subtle p-3 text-xs" data-official-mcp-registry>
      <div className="flex items-center gap-1.5 font-medium text-fg">
        <Globe size={13} />
        {en ? "Search Official MCP Registry" : "搜索官方 MCP Registry"}
      </div>
      <div className="flex gap-2">
        <input
          type="text"
          className={fieldClass}
          value={query}
          disabled={busy || searching}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) void search();
          }}
          placeholder={en ? "Search registry.modelcontextprotocol.io (e.g. slack, postgres, jira…)" : "搜索官方 MCP Registry（如 slack、postgres、jira、redis…）"}
        />
        <Button disabled={busy || searching} onClick={() => void search()}>
          {searching ? <Loader2 size={12} className="animate-spin" /> : <Search size={12} />}
          {en ? "Search" : "搜索"}
        </Button>
      </div>

      {results?.warning && <Note tone="warn">{results.warning}</Note>}

      {results && results.items.length === 0 && (
        <div className="text-[11px] text-fg-muted">{en ? "No matching servers found." : "未找到匹配的 MCP 服务。"}</div>
      )}

      {results && results.items.length > 0 && (
        <ul className="max-h-60 space-y-1.5 overflow-auto">
          {results.items.map((item) => (
            <li key={item.id} className="flex items-center gap-2.5 rounded-lg bg-surface px-2.5 py-2">
              <McpBrandIcon id={item.matchedPresetId} name={item.name} url={item.url} args={item.args} size={26} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <strong className="truncate text-fg">{item.name}</strong>
                  <span className="oc-mcp-badge" data-tone="local">{item.transport}</span>
                  {item.version && <span className="text-[10.5px] text-fg-muted">v{item.version}</span>}
                </div>
                <div className="truncate text-[11px] text-fg-muted">{item.description}</div>
              </div>
              <Button disabled={busy || addingId === item.id} onClick={() => void addRegistryItem(item)}>
                {addingId === item.id ? <Loader2 size={12} className="animate-spin" /> : null}
                {en ? "Add" : "添加"}
              </Button>
            </li>
          ))}
        </ul>
      )}

      {feedback && (
        <div role={feedback.tone === "err" ? "alert" : "status"}>
          <Note tone={feedback.tone}>{feedback.text}</Note>
        </div>
      )}
    </div>
  );
}

/** Declarative Plugin V2 configuration form rendered automatically from `manifest.configSchema`. */
export function PluginConfigPanel({
  plugin,
  request,
  busy = false,
  onSaved
}: {
  plugin: PluginRecordView;
  request: PluginRpcRequest;
  busy?: boolean;
  onSaved?: () => void;
}) {
  const en = useI18n().lang === "en";
  const schema = plugin.manifest.configSchema ?? [];
  const [values, setValues] = useState<Record<string, string>>({});
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [auth, setAuth] = useState<McpAuthStatusView | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void (request("pluginV2.config.get", { pluginId: plugin.id }) as Promise<{
      values?: Record<string, string | boolean>;
      auth?: McpAuthStatusView;
    }>)
      .then((res) => {
        if (!active) return;
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(res?.values ?? {})) next[k] = String(v);
        setValues(next);
        setAuth(res?.auth ?? null);
      })
      .catch(() => {})
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [plugin.id, request]);

  if (!schema.length) return null;

  const save = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const configPatch: Record<string, string> = {};
      const envPatch: Record<string, string> = {};
      const headerPatch: Record<string, string> = {};
      for (const field of schema) {
        if (field.type === "secret") {
          const val = (secrets[field.key] ?? "").trim();
          if (!val) continue;
          if (field.envKey) envPatch[field.envKey] = val;
          if (field.headerName) headerPatch[field.headerName] = val;
          if (!field.envKey && !field.headerName) envPatch[field.key] = val;
        } else {
          const val = (values[field.key] ?? "").trim();
          configPatch[field.key] = val;
        }
      }
      const res = (await request("pluginV2.config.save", {
        pluginId: plugin.id,
        values: configPatch,
        ...(Object.keys(envPatch).length ? { env: envPatch } : {}),
        ...(Object.keys(headerPatch).length ? { headers: headerPatch } : {})
      })) as { auth?: McpAuthStatusView };
      if (res?.auth) setAuth(res.auth);
      setSecrets({});
      setFeedback({ tone: "ok", text: en ? "Plugin configuration saved." : "插件配置已保存并应用。" });
      onSaved?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-3 space-y-2.5 rounded-xl bg-subtle p-3 text-xs" data-plugin-config-panel>
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-fg">{en ? "Plugin configuration" : "插件配置"}</span>
        {loading && <Loader2 size={12} className="animate-spin text-fg-muted" />}
      </div>
      <div className="grid gap-2.5">
        {schema.map((field) => {
          const label = en ? field.label : (field.labelZh ?? field.label);
          if (field.type === "boolean") {
            const checked = (values[field.key] ?? String(field.defaultValue ?? "false")) === "true";
            return (
              <div key={field.key} className="flex items-center justify-between gap-2">
                <span className="text-fg-muted">{label}</span>
                <Switch
                  label={label}
                  checked={checked}
                  disabled={busy || saving}
                  onChange={(next) => setValues((prev) => ({ ...prev, [field.key]: String(next) }))}
                />
              </div>
            );
          }
          if (field.type === "directory") {
            return (
              <label key={field.key} className="grid gap-1 text-fg-muted">
                <span>{label}{field.required ? " *" : ""}</span>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    className={fieldClass}
                    disabled={busy || saving}
                    value={values[field.key] ?? ""}
                    placeholder={field.placeholder ?? (en ? "Select or enter folder path" : "选择或填写文件夹路径")}
                    onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                  />
                  {canPickFolder && (
                    <Button
                      disabled={busy || saving}
                      onClick={() => void pickFolder(label).then((p) => { if (p) setValues((prev) => ({ ...prev, [field.key]: p })); })}
                    >
                      <FolderOpen size={13} />
                    </Button>
                  )}
                </div>
              </label>
            );
          }
          if (field.type === "select" && field.options?.length) {
            return (
              <label key={field.key} className="grid gap-1 text-fg-muted">
                <span>{label}</span>
                <select
                  className={fieldClass}
                  disabled={busy || saving}
                  value={values[field.key] ?? String(field.defaultValue ?? "")}
                  onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                >
                  {field.options.map((opt) => (
                    <option key={opt.value} value={opt.value}>{en ? opt.label : (opt.labelZh ?? opt.label)}</option>
                  ))}
                </select>
              </label>
            );
          }
          if (field.type === "secret") {
            const saved = Boolean(
              (field.envKey && auth?.envKeys.includes(field.envKey)) ||
              (field.headerName && auth?.headerKeys?.includes(field.headerName))
            );
            return (
              <label key={field.key} className="grid gap-1 text-fg-muted">
                <span>{label}{field.required ? " *" : ""}</span>
                <input
                  type="password"
                  autoComplete="off"
                  className={fieldClass}
                  disabled={busy || saving}
                  value={secrets[field.key] ?? ""}
                  placeholder={saved ? (en ? "Saved in 0600 vault (leave blank to keep)" : "已存于 0600 安全库（留空保持不变）") : field.placeholder ?? ""}
                  onChange={(e) => setSecrets((prev) => ({ ...prev, [field.key]: e.target.value }))}
                />
              </label>
            );
          }
          return (
            <label key={field.key} className="grid gap-1 text-fg-muted">
              <span>{label}{field.required ? " *" : ""}</span>
              <input
                type="text"
                className={fieldClass}
                disabled={busy || saving}
                value={values[field.key] ?? String(field.defaultValue ?? "")}
                placeholder={field.placeholder ?? ""}
                onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
              />
            </label>
          );
        })}
      </div>
      <div className="flex justify-end">
        <Button variant="primary" disabled={busy || saving} onClick={() => void save()}>
          {saving ? <Loader2 size={12} className="animate-spin" /> : null}
          {en ? "Save configuration" : "保存配置"}
        </Button>
      </div>
      {feedback && (
        <div role={feedback.tone === "err" ? "alert" : "status"}>
          <Note tone={feedback.tone}>{feedback.text}</Note>
        </div>
      )}
    </div>
  );
}
