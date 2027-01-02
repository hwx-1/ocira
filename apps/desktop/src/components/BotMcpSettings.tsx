import { TeamDialog } from "./TeamNavigation";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, ClipboardPaste, Download, FolderOpen, KeyRound, Loader2, Plus, Search, Sparkles, Trash2 } from "lucide-react";
import {
  matchMainstreamMcpServer,
  MCP_CATALOG_CATEGORIES,
  mcpCatalogTargetText,
  parseSmartMcpInput,
  type BotMcpConnectorBinding,
  type BotMcpServerConfig,
  type MainstreamMcpEntry,
  type McpAuthStatusView
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { canPickFolder, pickFolder } from "../lib/folder-picker";
import { useI18n } from "../lib/i18n";
import { McpBrandIcon } from "./McpIcon";
import { openSettings } from "./settings/settings-open-event";
import { filterMainstreamMcp, MCP_CATEGORY_LABELS, McpAuthVaultPanel, mcpAuthBadge, type McpMarketFilter } from "./settings/sections/McpMarket";
import { ExternalMcpImportSection } from "./settings/sections/SmartMcpImport";
import type { PluginRpcRequest } from "./settings/sections/plugin-actions";

const warnings: Record<string, [string, string]> = {
  "read-only": ["当前为只读模式，无法连接 MCP。", "Read-only mode blocks MCP connections."],
  offline: ["当前网络策略禁止连接 MCP。", "The current network policy blocks MCP."],
  expert: ["当前专家的工具权限不包含 MCP。", "This expert does not have MCP access."],
  model: ["对话模型不支持平台工具，请选择支持工具调用的模型。", "Choose a chat model that supports tool calls."]
};

interface GlobalConnectorItem {
  server: BotMcpServerConfig;
  auth?: McpAuthStatusView;
  binding?: BotMcpConnectorBinding;
  overriddenByBot?: boolean;
}

interface McpStatus {
  servers: BotMcpServerConfig[];
  auth?: Record<string, McpAuthStatusView>;
  globalConnectors?: GlobalConnectorItem[];
  blocker?: string;
  readOnly?: boolean;
  shared?: string[];
}

const desktop = "http://127.0.0.1:3845/mcp";
const field = "oc-field w-full px-3 py-2 text-[13px] text-fg";
const action = "oc-button shrink-0 disabled:opacity-50";
const rpcRequest: PluginRpcRequest = (method, params) => daemonRpc.request(method, params);

export function BotMcpSettings({ bot }: { bot: { id: string; updatedAt: number } }) {
  const en = useI18n().lang === "en";
  const [config, setConfig] = useState<McpStatus>({ servers: [] });
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ summary: string; tools: string[] }>();
  const [busy, setBusy] = useState("");
  const [adding, setAdding] = useState(false);
  const [presetQuery, setPresetQuery] = useState("");
  const [presetCategory, setPresetCategory] = useState<McpMarketFilter>("all");
  const [selectedPreset, setSelectedPreset] = useState<MainstreamMcpEntry | null>(null);
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [target, setTarget] = useState("");
  const [bearerToken, setBearerToken] = useState("");
  const [envDraft, setEnvDraft] = useState<Record<string, string>>({});
  const [configDraft, setConfigDraft] = useState<Record<string, string>>({});
  const [smartPaste, setSmartPaste] = useState("");
  const [smartFormat, setSmartFormat] = useState("");
  const [syncOpen, setSyncOpen] = useState(false);
  const [authOpenId, setAuthOpenId] = useState<string | null>(null);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++request.current;
    try {
      const data = await daemonRpc.request<McpStatus>("bot.mcp.list", { botId: bot.id });
      if (version === request.current) setConfig(data);
    } catch (err) {
      if (version === request.current) setError(err instanceof Error ? err.message : String(err));
    }
  }, [bot.id]);

  useEffect(() => {
    void refresh();
    return daemonRpc.onEvent(ev => {
      if (ev.type === "pluginV2.changed" && ev.phase === "scan-progress") return;
      if (ev.type === "permissions.changed" || ev.type === "pluginV2.changed" || ev.type === "models.updated") void refresh();
    });
  }, [refresh, bot.updatedAt]);

  const presets = useMemo(
    () => filterMainstreamMcp(presetQuery, presetCategory),
    [presetQuery, presetCategory]
  );

  const selectPreset = (entry: MainstreamMcpEntry) => {
    setSelectedPreset(entry);
    setName(entry.name);
    setTransport(entry.transport);
    setTarget(mcpCatalogTargetText(entry));
    setBearerToken("");
    setEnvDraft({});
    setError("");
  };

  const handleSmartPasteChange = (rawText: string) => {
    setSmartPaste(rawText);
    const parsed = parseSmartMcpInput(rawText);
    if (!parsed || !parsed.servers.length) {
      setSmartFormat("");
      return;
    }
    const first = parsed.servers[0];
    setSmartFormat(parsed.format);
    setName(first.name);
    setTransport(first.transport);
    setTarget(first.transport === "http" ? (first.url ?? "") : [first.command, ...(first.args ?? [])].filter(Boolean).join(" "));
    if (first.inlineSecrets?.bearerToken) setBearerToken(first.inlineSecrets.bearerToken);
    if (first.inlineSecrets?.env) setEnvDraft(first.inlineSecrets.env);
    setSelectedPreset(null);
    setError("");
  };

  const resetForm = () => {
    setName("");
    setTarget("");
    setBearerToken("");
    setEnvDraft({});
    setConfigDraft({});
    setSmartPaste("");
    setSmartFormat("");
    setSelectedPreset(null);
    setPresetQuery("");
    setPresetCategory("all");
  };

  const run = async (key: string, operation: () => Promise<void>) => {
    setBusy(key);
    setResult(undefined);
    setError("");
    try { await operation(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(""); }
  };
  const save = async (testAfterSave = false) => {
    // A JSON argv array supports spaces in executable paths without invoking a shell.
    const parts = transport === "stdio" && target.trimStart().startsWith("[")
      ? JSON.parse(target) as unknown : target.trim().split(/\s+/);
    if (transport === "stdio" && (!Array.isArray(parts) || !parts.length || parts.some(v => typeof v !== "string"))) {
      throw new Error(en ? "Enter a command or an array of strings." : "请填写命令或字符串数组。");
    }
    const saved = await daemonRpc.request<BotMcpServerConfig>("bot.mcp.save", {
      botId: bot.id,
      name: name.trim(),
      transport,
      ...(transport === "http"
        ? { url: target.trim() }
        : { command: (parts as string[])[0], args: (parts as string[]).slice(1) }),
      ...(selectedPreset ? { description: en ? selectedPreset.description : selectedPreset.descriptionZh } : {})
    });
    const envPatch: Record<string, string> = {};
    for (const [k, v] of Object.entries(envDraft)) {
      if (v.trim()) envPatch[k] = v.trim();
    }
    const configPatch: Record<string, string> = {};
    for (const [k, v] of Object.entries(configDraft)) {
      if (v.trim()) configPatch[k] = v.trim();
    }
    const authTarget = transport === "http" && saved.url ? { url: saved.url } : { serverId: saved.id };
    if (
      (transport === "http" && bearerToken.trim() && saved.url) ||
      (transport === "stdio" && Object.keys(envPatch).length && saved.id) ||
      Object.keys(configPatch).length
    ) {
      await daemonRpc.request("mcp.auth.save", {
        ...authTarget,
        ...(transport === "http" && bearerToken.trim() ? { bearerToken: bearerToken.trim() } : {}),
        ...(transport === "stdio" && Object.keys(envPatch).length ? { env: envPatch } : {}),
        ...(Object.keys(configPatch).length ? { config: configPatch } : {})
      });
    }
    resetForm();
    setAdding(false);
    await refresh();
    if (testAfterSave) await inspect(saved);
  };

  const inspect = async (server: BotMcpServerConfig) => {
    const found = await daemonRpc.request<{ count: number; tools: string[] }>("bot.mcp.inspect", { botId: bot.id, id: server.id });
    const figma = server.args?.includes("https://mcp.figma.com/mcp") || server.url === desktop || server.url === "https://mcp.figma.com/mcp";
    const write = !figma ? "" : found.tools.includes("use_figma")
      ? (en ? " · use_figma available. File edit access is still required." : " · 已发现 use_figma，写入还需文件编辑权限。")
      : (en ? " · No use_figma tool. Check client support and permissions." : " · 未发现 use_figma，无法直接写入画布。请检查客户端支持和权限。");
    setResult({ summary: server.name + (en ? " · Tools found " : " · 发现工具数 ") + found.count + write, tools: found.tools });
  };
  const block = config.blocker;
  return (
    <section className="space-y-4 text-[13px] leading-relaxed text-fg-muted">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="m-0 text-xl font-semibold text-fg">{en ? "MCP tools" : "MCP 工具"}</h4>
        <div className="flex items-center gap-1.5">
          <button type="button" className={action} onClick={() => setSyncOpen((v) => !v)}>
            <Download size={13} />{en ? "Sync editors" : "同步外部编辑器"}
          </button>
          <button type="button" className="oc-button oc-button--primary" onClick={() => { setAdding(true); setError(""); }}>
            <Plus size={14} />{en ? "Add server" : "添加服务"}
          </button>
        </div>
      </div>
      {syncOpen && (
        <ExternalMcpImportSection request={rpcRequest} botId={bot.id} busy={Boolean(busy)} onImported={() => { void refresh(); }} />
      )}
      <p className="m-0">{en ? "Desktop chats and tasks discover tools from the role and request. Review each connection and call."
        : "桌面对话和任务会按职责和需求查找工具。专属服务连接和工具调用需确认。仅填写职责不会安装服务。"}</p>
      {config.readOnly && !block && <div>{en ? "This role can discover only read-only tools." : "当前角色只可发现声明为只读的工具。"}</div>}
      {!!config.globalConnectors?.length && (
        <div className="space-y-2 rounded-xl bg-subtle/60 p-3" data-bot-global-connectors>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-fg">
              {en ? "Global MCP connector bindings" : "全局 MCP 连接器绑定"}
            </span>
            <span className="text-[11px] text-fg-muted">
              {en ? "Toggle availability or bind a dedicated account for this Bot" : "可按需启停或为该 Bot 绑定专属多账号"}
            </span>
          </div>
          <div className="grid gap-2">
            {config.globalConnectors.map((item) => {
              const enabled = !item.overriddenByBot && item.binding?.enabled !== false;
              const accounts = item.auth?.accounts ?? [];
              const boundAccountId = item.binding?.accountId ?? "";
              const bindKey = "bind:" + item.server.id;
              return (
                <div
                  key={item.server.id}
                  data-global-connector={item.server.id}
                  className="flex flex-wrap items-center gap-2.5 rounded-lg bg-surface px-2.5 py-2"
                >
                  <McpBrandIcon name={item.server.name} url={item.server.url} args={item.server.args} size={26} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-fg">{item.server.name}</span>
                      <span className="font-code text-[10.5px] text-fg-muted">{item.server.transport}</span>
                      {item.overriddenByBot && (
                        <span className="oc-mcp-badge" data-tone="neutral">{en ? "Overridden" : "已由专属服务覆盖"}</span>
                      )}
                    </div>
                  </div>
                  {!item.overriddenByBot && accounts.length > 0 && (
                    <select
                      aria-label={(en ? "Account for " : "绑定账号：") + item.server.name}
                      className="oc-field h-7 px-2 text-xs text-fg"
                      disabled={!!busy || !enabled}
                      value={boundAccountId}
                      onChange={(e) => {
                        const nextAccountId = e.target.value || null;
                        void run(bindKey, async () => {
                          await daemonRpc.request("bot.mcp.bind", {
                            botId: bot.id,
                            serverId: item.server.id,
                            enabled,
                            accountId: nextAccountId
                          });
                          await refresh();
                        });
                      }}
                    >
                      <option value="">{en ? "Default account" : "默认全局账号"}</option>
                      {accounts.map((acc) => (
                        <option key={acc.id} value={acc.id}>{acc.label || acc.id}</option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={enabled}
                    aria-label={(en ? "Enable " : "为当前 Bot 启用 ") + item.server.name}
                    disabled={!!busy || item.overriddenByBot}
                    className={"oc-button oc-button--compact " + (enabled ? "oc-button--primary" : "oc-button--subtle")}
                    onClick={() => void run(bindKey, async () => {
                      await daemonRpc.request("bot.mcp.bind", {
                        botId: bot.id,
                        serverId: item.server.id,
                        enabled: !enabled,
                        ...(boundAccountId ? { accountId: boundAccountId } : {})
                      });
                      await refresh();
                    })}
                  >
                    {enabled ? (en ? "Enabled" : "已启用") : (en ? "Muted" : "已停用")}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {!!config.shared?.length && (
        <div className="space-y-1.5">
          <div className="text-xs text-fg-muted">{en ? "Shared Ocira & plugin MCPs" : "已继承的全局 / 插件 MCP"}</div>
          <div className="oc-mcp-pill-list">
            {config.shared.map(sharedName => (
              <span key={sharedName} className="oc-mcp-pill">
                <McpBrandIcon name={sharedName} size={20} />
                <span className="truncate">{sharedName}</span>
              </span>
            ))}
          </div>
        </div>
      )}
      {block && <div className="rounded-lg bg-amber-bg p-2 text-fg">
        {warnings[block]?.[en ? 1 : 0]}
        {["read-only", "offline"].includes(block) &&
          <button type="button" className={action} onClick={() => openSettings("general")}>{en ? "Open settings" : "打开设置"}</button>}
      </div>}
      {adding && <TeamDialog title={en ? "Add MCP server" : "添加 MCP 服务"} onClose={() => { if (!busy) setAdding(false); }}>
        <div className="grid gap-3.5 text-[13px]">
        {error && <div className="break-all text-red" role="alert">{error}</div>}
        <div className="space-y-1.5 rounded-xl bg-subtle p-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-fg">
              <ClipboardPaste size={13} />
              {en ? "Smart paste (URL, JSON, Codex TOML, or npx/uvx command)" : "智能粘贴（直接粘贴 URL、JSON、Codex TOML 或 npx/uvx 命令）"}
            </span>
            {smartFormat && (
              <span className="oc-mcp-badge" data-tone="oauth">
                <Sparkles size={10} />
                {smartFormat}
              </span>
            )}
          </div>
          <textarea
            rows={2}
            className={field + " resize-y font-code text-xs"}
            value={smartPaste}
            onChange={e => handleSmartPasteChange(e.target.value)}
            placeholder={en ? "Paste any MCP URL, mcp.json snippet, Codex TOML, or CLI command to auto-fill…" : "粘贴任意 MCP URL、mcp.json、Codex config.toml 或 npx/claude/codex 命令自动填表…"}
          />
        </div>
        <div className="space-y-2">
          <div className="oc-search-field" style={{ minHeight: 34 }}>
            <Search size={14} />
            <input
              type="search"
              className="oc-field-inner"
              value={presetQuery}
              onChange={e => setPresetQuery(e.target.value)}
              placeholder={en ? "Filter mainstream MCP presets (Figma, GitHub, Notion…)" : "搜索主流 MCP 预设（Figma、GitHub、Notion、Supabase、飞书…）"}
            />
          </div>
          <div className="oc-mcp-subfilter" role="group" aria-label={en ? "Preset category" : "预设分类"}>
            {(["all", ...MCP_CATALOG_CATEGORIES] as const).map(cat => (
              <button
                key={cat}
                type="button"
                aria-pressed={presetCategory === cat}
                onClick={() => setPresetCategory(cat)}
              >
                {MCP_CATEGORY_LABELS[cat][en ? 1 : 0]}
              </button>
            ))}
          </div>
          <div className="oc-mcp-preset-list" data-bot-mcp-presets>
            {presets.map(entry => {
              const auth = mcpAuthBadge(entry.authMode, en);
              return (
                <button
                  key={entry.id}
                  type="button"
                  aria-pressed={selectedPreset?.id === entry.id}
                  className="oc-mcp-preset-item"
                  onClick={() => selectPreset(entry)}
                >
                  <McpBrandIcon brand={entry.brand} size={28} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-fg">{en ? entry.name : entry.nameZh}</span>
                    <span className="block truncate text-[10.5px] text-fg-muted">{auth.label} · {entry.transport}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        {!!selectedPreset?.configFields?.length && (
          <div className="grid gap-2 rounded-xl bg-subtle p-2.5">
            {selectedPreset.configFields.map((cfgField) => {
              const label = en ? cfgField.label : (cfgField.labelZh ?? cfgField.label);
              return (
                <label key={cfgField.key} className="grid gap-1 text-xs">
                  <span className="font-medium text-fg">{label}{cfgField.required ? " *" : ""}</span>
                  <div className="flex gap-1.5">
                    <input
                      type={cfgField.type === "secret" ? "password" : "text"}
                      autoComplete="off"
                      className={field}
                      value={configDraft[cfgField.key] ?? ""}
                      placeholder={cfgField.placeholder ?? ""}
                      onChange={e => setConfigDraft(prev => ({ ...prev, [cfgField.key]: e.target.value }))}
                    />
                    {cfgField.type === "directory" && canPickFolder && (
                      <button
                        type="button"
                        className={action}
                        onClick={() => void pickFolder(label).then((p) => {
                          if (p) setConfigDraft(prev => ({ ...prev, [cfgField.key]: p }));
                        })}
                      >
                        <FolderOpen size={13} />
                      </button>
                    )}
                  </div>
                </label>
              );
            })}
          </div>
        )}
        <details className="settings-fold" open={!selectedPreset}>
          <summary className="text-xs text-fg-muted">
            <ChevronRight size={13} />
            {selectedPreset
              ? (en ? `Advanced parameters (${selectedPreset.name} · ${transport})` : `高级参数（已自动填充 ${selectedPreset.name} · ${transport}）`)
              : (en ? "Manual connection parameters" : "手动连接参数")}
          </summary>
          <div className="mt-2.5 grid gap-3">
            <label className="grid gap-1.5">{en ? "Service name" : "服务名称"}<input className={field} value={name} onChange={e => setName(e.target.value)} placeholder={en ? "Service name" : "服务名称"} /></label>
            <div className="team-segments">
              {(["stdio", "http"] as const).map(kind => <button type="button" key={kind} aria-pressed={kind === transport}
                className={"flex-1 rounded py-1 font-code " + (kind === transport ? "bg-active text-fg" : "hover:bg-hover")}
                onClick={() => { if (kind !== transport) { setTransport(kind); setTarget(""); setSelectedPreset(null); } }}>{kind}</button>)}
            </div>
            <label className="grid gap-1.5">{transport === "http" ? "URL" : en ? "Command and arguments" : "命令与参数"}<textarea rows={2} className={field + " resize-y font-code"} value={target} onChange={e => setTarget(e.target.value)}
              placeholder={transport === "http" ? "https://mcp.example.com/mcp" : "npx -y …"} /></label>
          </div>
        </details>
        {transport === "http" && selectedPreset?.supportsBearerToken && selectedPreset.authMode === "credentials" && (
          <label className="grid gap-1.5 text-xs">
            {en ? (selectedPreset.bearerHint ?? "Access Token / PAT") : (selectedPreset.bearerHintZh ?? "访问令牌（仅存 0600 凭证库）")}
            <input
              type="password"
              autoComplete="off"
              className={field}
              value={bearerToken}
              onChange={e => setBearerToken(e.target.value)}
              placeholder={en ? "Paste token (optional, stored in local 0600 vault)" : "粘贴令牌（仅存本机 0600 凭证库，不写入配置文件）"}
            />
          </label>
        )}
        {transport === "stdio" && !!selectedPreset?.envFields?.length && (
          <div className="grid gap-2">
            {selectedPreset.envFields.map(item => (
              <label key={item.key} className="grid gap-1 text-xs">
                <span>{en ? item.label : item.labelZh} <code className="text-[10.5px]">{item.key}</code></span>
                <input
                  type={item.secret === false ? "text" : "password"}
                  autoComplete="off"
                  className={field}
                  value={envDraft[item.key] ?? ""}
                  onChange={e => setEnvDraft(prev => ({ ...prev, [item.key]: e.target.value }))}
                  placeholder={item.placeholder ?? item.key}
                />
              </label>
            ))}
          </div>
        )}
        <div className="text-xs leading-relaxed text-fg-muted">
          {selectedPreset
            ? (en ? selectedPreset.setupHint : selectedPreset.setupHintZh)
            : transport === "http"
              ? (en ? "Use Streamable HTTP. Local Figma desktop cannot write to the canvas." : "使用 Streamable HTTP 地址。本机 Figma 桌面服务不支持写入画布。")
              : (en ? "For paths with spaces, enter a JSON array of command and arguments." : "路径含空格时，请用 JSON 数组填写命令和参数。")}
        </div>
        <div className="flex flex-wrap justify-end gap-1.5">
          <button type="button" className={action} disabled={!!busy} onClick={() => setAdding(false)}>{en ? "Cancel" : "取消"}</button>
          <button type="button" className={action} disabled={!name.trim() || !target.trim() || !!busy}
            onClick={() => void run("save", () => save(false))}>{en ? "Save" : "保存"}</button>
          <button type="button" className="oc-button oc-button--primary" disabled={!name.trim() || !target.trim() || !!busy || Boolean(block && block !== "model")}
            onClick={() => void run("save-test", () => save(true))}>{en ? "Save & Test" : "保存并测试连接"}</button>
        </div>
        </div>
      </TeamDialog>}
      {!config.servers.length && !adding && <div>{en ? "No dedicated servers configured." : "尚未配置专属服务。"}</div>}
      {config.servers.map(srv => {
        const srvAuth = config.auth?.[srv.id];
        const preset = matchMainstreamMcpServer({ name: srv.name, url: srv.url, args: srv.args });
        const needsOAuth = srv.transport === "http" && Boolean(preset?.oauthDcr) && !srvAuth?.hasOAuthToken && !srvAuth?.hasBearerToken;
        return <div key={srv.id} className="border-t border-line-strong py-3.5">
        <div className="flex items-center gap-3">
        <McpBrandIcon name={srv.name} url={srv.url} args={srv.args} size={34} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate font-medium text-fg">{srv.name} · {srv.transport}</span>
            {(srvAuth?.hasOAuthToken || srvAuth?.hasBearerToken || !!srvAuth?.envKeys.length || !!srvAuth?.headerKeys?.length) && (
              <span className="oc-mcp-badge shrink-0" data-tone="connected">
                {srvAuth.hasOAuthToken ? (en ? "OAuth" : "已授权") : (en ? "Configured" : "已配凭证")}
              </span>
            )}
          </div>
          <div className="truncate font-code text-xs">{srv.url || [srv.command, ...srv.args ?? []].join(" ")}</div>
        </div>
        <button type="button" className={action} disabled={!!busy} aria-expanded={authOpenId === srv.id}
          onClick={() => setAuthOpenId(authOpenId === srv.id ? null : srv.id)}>
          <KeyRound size={12} />{en ? "Auth" : "凭证"}
        </button>
        <button type="button" className={action} disabled={!!busy || !srv.enabled || !!block && block !== "model"}
          onClick={() => void run(srv.id, () => inspect(srv))}>
          {busy === srv.id ? <Loader2 size={13} className="animate-spin" /> : needsOAuth ? (en ? "Authorize" : "授权测试") : (en ? "Test" : "测试")}
        </button>
        <button type="button" className={action + " hover:text-red"} disabled={!!busy} aria-label={(en ? "Remove " : "删除 ") + srv.name}
          onClick={() => void run("delete", async () => {
            await daemonRpc.request("bot.mcp.delete", { botId: bot.id, id: srv.id });
            await refresh();
          })}><Trash2 size={12} /></button>
        </div>
        {authOpenId === srv.id && (
          <div className="mt-2.5">
            <McpAuthVaultPanel
              transport={srv.transport}
              url={srv.url}
              serverId={srv.id}
              preset={preset}
              initialStatus={srvAuth}
              request={rpcRequest}
              disabled={!!busy}
              onStatusChange={() => { void refresh(); }}
            />
          </div>
        )}
      </div>;
      })}
      {!adding && error && <div className="break-all text-red" role="alert">{error}</div>}
      {result && <div className="break-all text-fg">
        <div role="status">{result.summary}</div>
        {!!result.tools.length && <details>
          <summary className="cursor-pointer text-accent">{en ? "Available tools" : "可用工具"}</summary>
          <div className="max-h-32 overflow-auto whitespace-pre-wrap font-code text-fg-muted">{result.tools.join("\n")}</div>
        </details>}
      </div>}
    </section>
  );
}
