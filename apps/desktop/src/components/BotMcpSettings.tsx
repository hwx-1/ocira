import { TeamDialog } from "./TeamNavigation";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Plus, Search, Trash2 } from "lucide-react";
import {
  matchMainstreamMcpServer,
  MCP_CATALOG_CATEGORIES,
  mcpCatalogTargetText,
  type BotMcpServerConfig,
  type MainstreamMcpEntry,
  type McpAuthStatusView
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { useI18n } from "../lib/i18n";
import { McpBrandIcon } from "./McpIcon";
import { openSettings } from "./settings/settings-open-event";
import { filterMainstreamMcp, MCP_CATEGORY_LABELS, mcpAuthBadge, type McpMarketFilter } from "./settings/sections/McpMarket";

const warnings: Record<string, [string, string]> = {
  "read-only": ["当前为只读模式，无法连接 MCP。", "Read-only mode blocks MCP connections."],
  never: ["「从不询问」会拒绝 MCP 请求。请在设置中选择「全部询问」或「按风险」。", "Never ask blocks MCP. Choose Always ask or By risk in Settings."],
  offline: ["当前网络策略禁止连接 MCP。", "The current network policy blocks MCP."],
  expert: ["当前专家的工具权限不包含 MCP。", "This expert does not have MCP access."],
  model: ["对话模型不支持平台工具，请选择支持工具调用的模型。", "Choose a chat model that supports tool calls."]
};

interface McpStatus {
  servers: BotMcpServerConfig[];
  auth?: Record<string, McpAuthStatusView>;
  blocker?: string;
  readOnly?: boolean;
  shared?: string[];
}

const desktop = "http://127.0.0.1:3845/mcp";
const field = "oc-field w-full px-3 py-2 text-[13px] text-fg";
const action = "oc-button shrink-0 disabled:opacity-50";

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

  const resetForm = () => {
    setName("");
    setTarget("");
    setBearerToken("");
    setEnvDraft({});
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
  const save = async () => {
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
    if (transport === "http" && bearerToken.trim() && saved.url) {
      await daemonRpc.request("mcp.auth.save", { url: saved.url, bearerToken: bearerToken.trim() });
    } else if (transport === "stdio" && Object.keys(envPatch).length && saved.id) {
      await daemonRpc.request("mcp.auth.save", { serverId: saved.id, env: envPatch });
    }
    resetForm();
    setAdding(false);
    await refresh();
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
      <div className="flex items-center justify-between">
        <h4 className="m-0 text-xl font-semibold text-fg">{en ? "MCP tools" : "MCP 工具"}</h4>
        <button type="button" className="oc-button oc-button--primary" onClick={() => { setAdding(true); setError(""); }}>
          <Plus size={14} />{en ? "Add server" : "添加服务"}
        </button>
      </div>
      <p className="m-0">{en ? "Desktop chats and tasks discover tools from the role and request. Review each connection and call."
        : "桌面对话和任务会按职责和需求查找工具。专属服务连接和工具调用需确认。仅填写职责不会安装服务。"}</p>
      {config.readOnly && !block && <div>{en ? "This role can discover only read-only tools." : "当前角色只可发现声明为只读的工具。"}</div>}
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
        {["never", "read-only", "offline"].includes(block) &&
          <button type="button" className={action} onClick={() => openSettings("configuration")}>{en ? "Open settings" : "打开设置"}</button>}
      </div>}
      {adding && <TeamDialog title={en ? "Add MCP server" : "添加 MCP 服务"} onClose={() => { if (!busy) setAdding(false); }}>
        <div className="grid gap-3.5 text-[13px]">
        {error && <div className="break-all text-red" role="alert">{error}</div>}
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
        <label className="grid gap-1.5">{en ? "Service name" : "服务名称"}<input className={field} value={name} onChange={e => setName(e.target.value)} placeholder={en ? "Service name" : "服务名称"} /></label>
        <div className="team-segments">
          {(["stdio", "http"] as const).map(kind => <button type="button" key={kind} aria-pressed={kind === transport}
            className={"flex-1 rounded py-1 font-code " + (kind === transport ? "bg-active text-fg" : "hover:bg-hover")}
            onClick={() => { if (kind !== transport) { setTransport(kind); setTarget(""); setSelectedPreset(null); } }}>{kind}</button>)}
        </div>
        <label className="grid gap-1.5">{transport === "http" ? "URL" : en ? "Command and arguments" : "命令与参数"}<textarea rows={2} className={field + " resize-y font-code"} value={target} onChange={e => setTarget(e.target.value)}
          placeholder={transport === "http" ? "https://mcp.example.com/mcp" : "npx -y …"} /></label>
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
        <div className="flex justify-end gap-1">
          <button type="button" className={action} disabled={!!busy} onClick={() => setAdding(false)}>{en ? "Cancel" : "取消"}</button>
          <button type="button" className="oc-button oc-button--primary" disabled={!name.trim() || !target.trim() || !!busy}
            onClick={() => void run("save", save)}>{en ? "Save" : "保存"}</button>
        </div>
        </div>
      </TeamDialog>}
      {!config.servers.length && !adding && <div>{en ? "No dedicated servers configured." : "尚未配置专属服务。"}</div>}
      {config.servers.map(srv => {
        const srvAuth = config.auth?.[srv.id];
        const preset = matchMainstreamMcpServer({ name: srv.name, url: srv.url, args: srv.args });
        const needsOAuth = srv.transport === "http" && Boolean(preset?.oauthDcr) && !srvAuth?.hasOAuthToken && !srvAuth?.hasBearerToken;
        return <div key={srv.id} className="flex items-center gap-3 border-t border-line-strong py-3.5">
        <McpBrandIcon name={srv.name} url={srv.url} args={srv.args} size={34} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate font-medium text-fg">{srv.name} · {srv.transport}</span>
            {(srvAuth?.hasOAuthToken || srvAuth?.hasBearerToken || !!srvAuth?.envKeys.length) && (
              <span className="oc-mcp-badge shrink-0" data-tone="connected">
                {srvAuth.hasOAuthToken ? (en ? "OAuth" : "已授权") : (en ? "Configured" : "已配凭证")}
              </span>
            )}
          </div>
          <div className="truncate font-code text-xs">{srv.url || [srv.command, ...srv.args ?? []].join(" ")}</div>
        </div>
        <button type="button" className={action} disabled={!!busy || !srv.enabled || !!block && block !== "model"}
          onClick={() => void run(srv.id, () => inspect(srv))}>
          {busy === srv.id ? <Loader2 size={13} className="animate-spin" /> : needsOAuth ? (en ? "Authorize" : "授权测试") : (en ? "Test" : "测试")}
        </button>
        <button type="button" className={action + " hover:text-red"} disabled={!!busy} aria-label={(en ? "Remove " : "删除 ") + srv.name}
          onClick={() => void run("delete", async () => {
            await daemonRpc.request("bot.mcp.delete", { botId: bot.id, id: srv.id });
            await refresh();
          })}><Trash2 size={12} /></button>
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
