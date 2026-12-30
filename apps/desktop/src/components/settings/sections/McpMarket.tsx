import { mcpIssue } from "./mcp-present";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronRight, ExternalLink, KeyRound, Loader2, LogOut, Package, Search, ShieldCheck } from "lucide-react";
import {
  MAINSTREAM_MCP_CATALOG,
  MCP_CATALOG_CATEGORIES,
  mcpCatalogTargetText,
  type BotMcpServerConfig,
  type MainstreamMcpEntry,
  type McpAuthStatusView,
  type McpCatalogAuthMode,
  type McpCatalogCategory,
  type UserMcpConnectResult,
  type UserMcpRuntimeStatus
} from "@myagent/protocol-sdk";
import { useI18n } from "../../../lib/i18n";
import { McpBrandIcon } from "../../McpIcon";
import { openSettings } from "../settings-open-event";
import { Button, Note, Switch } from "../primitives";
import { NpmInstallForm } from "./NpmInstallForm";
import { userMcpExtensionStatus, type ExtensionStatus } from "./plugin-catalog";
import { PluginState } from "./PluginShelf";
import type { PluginRpcRequest } from "./plugin-actions";

export type McpMarketFilter = "all" | McpCatalogCategory;

export const MCP_CATEGORY_LABELS: Record<McpMarketFilter, [string, string]> = {
  all: ["全部", "All"],
  design: ["设计与创意", "Design"],
  engineering: ["研发与代码", "Engineering"],
  productivity: ["办公与协作", "Productivity"],
  "cloud-data": ["云与数据库", "Cloud & Data"],
  "browser-search": ["浏览器与检索", "Browser & Search"],
  "business-ai": ["商业与 AI", "Business & AI"]
};

const MCP_BLOCKER_NOTES: Record<string, [string, string]> = {
  "read-only": ["当前沙箱为只读模式，无法连接 MCP。", "Read-only mode blocks MCP connections."],
  never: ["「从不询问」审批策略会禁用 MCP。请在设置中选择「全部询问」或「按风险」。", "Never ask blocks MCP. Choose Always ask or By risk in Settings."],
  offline: ["当前网络策略禁止连接 MCP。", "The current network policy blocks MCP."]
};

export function mcpBlockerText(blocker: string | undefined, en: boolean): string | undefined {
  if (!blocker) return undefined;
  return MCP_BLOCKER_NOTES[blocker]?.[en ? 1 : 0] ?? blocker;
}

export function mcpAuthBadge(mode: McpCatalogAuthMode, en: boolean): { label: string; tone: string } {
  switch (mode) {
    case "oauth":
      return { label: en ? "OAuth 2.1" : "OAuth 自动登录", tone: "oauth" };
    case "none":
      return { label: en ? "No auth" : "免密直连", tone: "free" };
    case "local":
      return { label: en ? "Local" : "本地直连", tone: "local" };
    case "credentials":
      return { label: en ? "Token / Key" : "需填凭证", tone: "cred" };
  }
}

export function filterMainstreamMcp(query: string, category: McpMarketFilter = "all"): MainstreamMcpEntry[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = MAINSTREAM_MCP_CATALOG.filter((entry) => {
    if (category !== "all" && entry.category !== category) return false;
    if (!tokens.length) return true;
    const text = [
      entry.id,
      entry.brand,
      entry.name,
      entry.nameZh,
      entry.vendor,
      entry.description,
      entry.descriptionZh,
      entry.npmPackage,
      entry.url,
      ...entry.keywords
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return tokens.every((token) => text.includes(token));
  });
  return [...filtered].sort((a, b) => Number(Boolean(b.featured)) - Number(Boolean(a.featured)));
}

export function McpMarketSection({
  query = "",
  configuredIds,
  hiddenIds,
  userMcpByPreset,
  userMcpAuth,
  userMcpRuntime,
  connectingPresetIds,
  busy = false,
  onToggle,
  onSelect,
  compact = false,
  showSearch = false
}: {
  query?: string;
  configuredIds: ReadonlySet<string>;
  hiddenIds?: ReadonlySet<string>;
  userMcpByPreset?: ReadonlyMap<string, BotMcpServerConfig>;
  userMcpAuth?: Readonly<Record<string, McpAuthStatusView>>;
  userMcpRuntime?: Readonly<Record<string, UserMcpRuntimeStatus>>;
  connectingPresetIds?: ReadonlySet<string>;
  busy?: boolean;
  onToggle?: (entry: MainstreamMcpEntry, enabled: boolean) => void;
  onSelect: (entry: MainstreamMcpEntry) => void;
  compact?: boolean;
  showSearch?: boolean;
}) {
  const en = useI18n().lang === "en";
  const [category, setCategory] = useState<McpMarketFilter>("all");
  const [localQuery, setLocalQuery] = useState("");
  const effectiveQuery = showSearch ? localQuery : query;
  const rows = useMemo(() => {
    const matched = filterMainstreamMcp(effectiveQuery, category);
    if (!hiddenIds?.size) return matched;
    return matched.filter((entry) => !hiddenIds.has(entry.id));
  }, [effectiveQuery, category, hiddenIds]);

  return (
    <section className={compact ? "space-y-3" : "oc-mcp-market"} data-mcp-market>
      {!compact && (
        <div className="oc-mcp-market-head">
          <h3>{en ? "Mainstream MCP Services" : "主流 MCP 服务"}</h3>
          <span>
            {en
              ? `${rows.length} services · Flip switch to auto-connect`
              : `共 ${rows.length} 款 · 打开开关即可自动连接或唤起授权`}
          </span>
        </div>
      )}
      {showSearch && (
        <div className="oc-extension-search" style={{ height: 36 }}>
          <Search size={14} />
          <input
            type="text"
            role="searchbox"
            data-plugin-search
            value={localQuery}
            autoComplete="off"
            aria-label={en ? "Search mainstream MCP" : "搜索主流 MCP"}
            placeholder={en ? "Search Figma, GitHub, Notion, Supabase, Playwright…" : "搜索 Figma、GitHub、Notion、Supabase、飞书、高德…"}
            onChange={(e) => setLocalQuery(e.target.value)}
          />
        </div>
      )}
      <div className="oc-mcp-subfilter" role="group" aria-label={en ? "MCP categories" : "MCP 分类"}>
        {(["all", ...MCP_CATALOG_CATEGORIES] as const).map((cat) => (
          <button
            key={cat}
            type="button"
            aria-pressed={category === cat}
            onClick={() => setCategory(cat)}
          >
            {MCP_CATEGORY_LABELS[cat][en ? 1 : 0]}
          </button>
        ))}
      </div>
      {rows.length === 0 ? (
        <div className="py-6 text-center text-xs text-fg-muted" role="status">
          {effectiveQuery.trim()
            ? en ? "No matching mainstream MCP services." : "没有匹配的主流 MCP 服务。"
            : en ? "All matching MCP services are shown in your active list above." : "当前分类下的主流 MCP 均已在上方已接入列表中。"}
        </div>
      ) : (
        <ul className="oc-extension-grid">
          {rows.map((entry) => {
            const existing = userMcpByPreset?.get(entry.id);
            const authStatus = existing ? userMcpAuth?.[existing.id] : undefined;
            const runtime = existing ? userMcpRuntime?.[existing.id] : undefined;
            const isConnecting = Boolean(connectingPresetIds?.has(entry.id) || runtime?.state === "connecting");
            const isConfigured = Boolean(existing) || configuredIds.has(entry.id);
            const isChecked = isConnecting || (existing ? existing.enabled : configuredIds.has(entry.id));
            const cardStatus: ExtensionStatus = isConnecting
              ? "connecting"
              : existing
                ? userMcpExtensionStatus(existing, entry, runtime, authStatus)
                : isConfigured
                  ? "enabled"
                  : "disconnected";
            const auth = mcpAuthBadge(entry.authMode, en);
            const metaDetail =
              runtime?.state === "connected" && runtime.toolCount != null
                ? en ? `${runtime.toolCount} tools` : `${runtime.toolCount} 个工具`
                : auth.label;
            const title = en ? entry.name : entry.nameZh;
            const desc = en ? entry.description : entry.descriptionZh;
            return (
              <li key={entry.id} data-mcp-preset={entry.id} data-configured={isConfigured}>
                <button
                  type="button"
                  className="oc-extension-open"
                  onClick={() => onSelect(entry)}
                  title={[title, desc, runtime?.lastError && mcpIssue(runtime.lastError, en, entry).title].filter(Boolean).join("\n")}
                >
                  <McpBrandIcon brand={entry.brand} size={compact ? 36 : 42} />
                  <span className="oc-extension-copy">
                    <strong>{title}</strong>
                    <span>{desc}</span>
                    <span className="oc-extension-meta">
                      <span>MCP</span>
                      <PluginState status={cardStatus} title={runtime?.lastError && mcpIssue(runtime.lastError, en, entry).title} />
                      <span>{metaDetail}</span>
                    </span>
                  </span>
                  {!onToggle && <ChevronRight className="oc-extension-forward" size={15} />}
                </button>
                {onToggle && (
                  <Switch
                    label={title}
                    checked={isChecked}
                    disabled={busy || isConnecting}
                    onChange={(enabled) => onToggle(entry, enabled)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

const fieldClass = "oc-field w-full px-3 py-2 text-[13px] text-fg";

export function McpAuthVaultPanel({
  transport,
  url,
  serverId,
  preset,
  initialStatus,
  request,
  disabled,
  onStatusChange
}: {
  transport: "stdio" | "http";
  url?: string | null;
  serverId?: string;
  preset?: MainstreamMcpEntry;
  initialStatus?: McpAuthStatusView;
  request: PluginRpcRequest;
  disabled?: boolean;
  onStatusChange?: (status: McpAuthStatusView) => void;
}) {
  const en = useI18n().lang === "en";
  const [status, setStatus] = useState<McpAuthStatusView | undefined>(initialStatus);
  const [bearerToken, setBearerToken] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [envDraft, setEnvDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  const authTarget = useMemo(() => {
    if (transport === "http" && url?.trim()) return { url: url.trim() };
    if (serverId) return { serverId };
    return null;
  }, [transport, url, serverId]);

  const refreshStatus = useCallback(async () => {
    if (!authTarget) return;
    try {
      const res = (await request("mcp.auth.status", authTarget)) as { status?: McpAuthStatusView };
      if (res?.status) {
        setStatus(res.status);
        onStatusChange?.(res.status);
      }
    } catch {
      /* ignore while URL is being edited */
    }
  }, [authTarget, request, onStatusChange]);

  useEffect(() => {
    setStatus(initialStatus);
  }, [initialStatus]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const needsBearer = transport === "http" && (preset?.supportsBearerToken || preset?.authMode === "credentials" || !preset);
  const envFields = transport === "stdio" ? (preset?.envFields ?? []) : [];
  if (!needsBearer && !envFields.length && !preset?.oauthDcr && !status?.hasOAuthToken && !status?.hasBearerToken) {
    return null;
  }

  const saveCredentials = async () => {
    if (!authTarget) return;
    setSaving(true);
    setFeedback(null);
    try {
      const envPatch: Record<string, string> = {};
      for (const [k, v] of Object.entries(envDraft)) {
        if (v.trim()) envPatch[k] = v.trim();
      }
      const res = (await request("mcp.auth.save", {
        ...authTarget,
        ...(bearerToken.trim() ? { bearerToken: bearerToken.trim() } : {}),
        ...(clientId.trim() ? { clientId: clientId.trim() } : {}),
        ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
        ...(Object.keys(envPatch).length ? { env: envPatch } : {})
      })) as { status?: McpAuthStatusView };
      if (res?.status) {
        setStatus(res.status);
        onStatusChange?.(res.status);
      }
      setBearerToken("");
      setClientId("");
      setClientSecret("");
      setEnvDraft({});
      setFeedback({ tone: "ok", text: en ? "Saved securely to local 0600 vault." : "已安全保存到本机 0600 凭证库。" });
    } catch (err) {
      setFeedback({ tone: "err", text: en ? "Could not save the credentials. Check the values and retry." : "凭证保存失败，请检查输入后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const clearAuth = async (scope: "all" | "oauth" | "credentials") => {
    if (!authTarget) return;
    setSaving(true);
    setFeedback(null);
    try {
      const res = (await request("mcp.auth.clear", { ...authTarget, scope })) as { status?: McpAuthStatusView };
      if (res?.status) {
        setStatus(res.status);
        onStatusChange?.(res.status);
      }
      setFeedback({ tone: "ok", text: en ? "Cleared stored authorization." : "已清除本地授权与凭证。" });
    } catch (err) {
      setFeedback({ tone: "err", text: en ? "Could not clear the saved credentials." : "清除凭证失败，请重试。" });
    } finally {
      setSaving(false);
    }
  };

  const hasDraft = Boolean(
    bearerToken.trim() || clientId.trim() || clientSecret.trim() || Object.values(envDraft).some((v) => v.trim())
  );

  return (
    <div className="space-y-2.5 rounded-xl bg-subtle p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-fg">
          <KeyRound size={13} />
          {en ? "Authorization & Local Vault (0600)" : "授权状态与本机安全凭证库（0600）"}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {status?.hasOAuthToken && (
            <span className="oc-mcp-badge" data-tone={status.oauthExpired ? "cred" : "connected"}>
              <ShieldCheck size={11} />
              {status.oauthExpired
                ? en ? "OAuth expired (auto-refresh)" : "OAuth 已过期（自动续期）"
                : en ? "OAuth signed in" : "OAuth 已授权"}
            </span>
          )}
          {status?.hasBearerToken && (
            <span className="oc-mcp-badge" data-tone="connected">
              {en ? "Token " : "令牌 "}
              {status.bearerHint ?? "••••"}
            </span>
          )}
          {!!status?.envKeys.length && (
            <span className="oc-mcp-badge" data-tone="connected">
              {en ? `Env (${status.envKeys.length})` : `环境变量 (${status.envKeys.length})`}
            </span>
          )}
          {(status?.hasOAuthToken || status?.hasBearerToken || !!status?.envKeys.length || status?.hasClientId) && (
            <button
              type="button"
              disabled={disabled || saving}
              className="oc-button oc-button--compact text-red"
              onClick={() => void clearAuth("all")}
            >
              <LogOut size={11} />
              {en ? "Sign out / Clear" : "清除授权"}
            </button>
          )}
        </div>
      </div>

      {!authTarget && transport === "stdio" && (
        <div className="text-[11px] text-fg-muted">
          {en ? "Save the service first to attach encrypted environment variables." : "请先保存服务，再绑定环境变量凭证（或直接填写后随保存一并写入）。"}
        </div>
      )}

      {needsBearer && authTarget && (
        <label className="grid gap-1 text-[11.5px] text-fg-muted">
          {preset?.authMode === "oauth"
            ? en ? "Optional Bearer Token (leave empty to use 1-click browser OAuth)" : "可选访问令牌（留空即可自动唤起浏览器 OAuth 登录）"
            : en ? (preset?.bearerHint ?? "Access Token / Bearer Token") : (preset?.bearerHintZh ?? "访问令牌（Bearer Token / PAT）")}
          <input
            type="password"
            autoComplete="off"
            className={fieldClass}
            disabled={disabled || saving}
            value={bearerToken}
            onChange={(e) => setBearerToken(e.target.value)}
            placeholder={
              status?.hasBearerToken
                ? en ? `Saved (${status.bearerHint}) — paste new token to replace` : `已保存（${status.bearerHint}），留空保持不变`
                : en ? "Paste token (never stored in mcp.json or sent to models)" : "粘贴令牌（仅存本机 0600 凭证库，永不泄露给模型）"
            }
          />
        </label>
      )}

      {transport === "http" && (preset?.oauthDcr === false || preset?.authMode === "oauth") && authTarget && (
        <details className="text-[11px] text-fg-muted">
          <summary className="cursor-pointer select-none">
            {en ? "Advanced: custom OAuth Client ID (optional)" : "高级：自定义 OAuth Client ID（可选）"}
          </summary>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            <input
              type="text"
              autoComplete="off"
              className={fieldClass}
              disabled={disabled || saving}
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder={status?.hasClientId ? (en ? "Client ID saved" : "已保存 Client ID") : "OAuth Client ID"}
            />
            <input
              type="password"
              autoComplete="off"
              className={fieldClass}
              disabled={disabled || saving}
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              placeholder="OAuth Client Secret (optional)"
            />
          </div>
        </details>
      )}

      {envFields.length > 0 && authTarget && (
        <div className="grid gap-2">
          {envFields.map((item) => {
            const saved = status?.envKeys.includes(item.key);
            return (
              <label key={item.key} className="grid gap-1 text-[11.5px] text-fg-muted">
                <span>
                  {en ? item.label : item.labelZh} <code className="text-[10.5px]">{item.key}</code>
                </span>
                <input
                  type={item.secret === false ? "text" : "password"}
                  autoComplete="off"
                  className={fieldClass}
                  disabled={disabled || saving}
                  value={envDraft[item.key] ?? ""}
                  onChange={(e) => setEnvDraft((prev) => ({ ...prev, [item.key]: e.target.value }))}
                  placeholder={saved ? (en ? "Saved — enter new value to update" : "已保存（留空保持不变）") : item.placeholder ?? item.key}
                />
              </label>
            );
          })}
        </div>
      )}

      {hasDraft && authTarget && (
        <div className="flex justify-end">
          <Button variant="primary" disabled={disabled || saving} onClick={() => void saveCredentials()}>
            {saving ? <Loader2 size={12} className="animate-spin" /> : null}
            {en ? "Save credentials" : "保存安全凭证"}
          </Button>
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

export function McpPresetSetup({
  entry,
  existing,
  initialAuthStatus,
  initialRuntime,
  busy,
  blocker,
  run,
  request,
  onSaved,
  onConnected,
  onToggle,
  onInstalledNpm,
  onBack
}: {
  entry: MainstreamMcpEntry;
  existing?: BotMcpServerConfig;
  initialAuthStatus?: McpAuthStatusView;
  initialRuntime?: UserMcpRuntimeStatus;
  busy: boolean;
  blocker?: string;
  run: (action: () => Promise<unknown>, success?: string) => Promise<void>;
  request: PluginRpcRequest;
  onSaved: (server: BotMcpServerConfig) => void;
  onConnected?: (result: UserMcpConnectResult) => void;
  onToggle?: (enabled: boolean) => void;
  onInstalledNpm?: (id: string, label: string) => void;
  onBack?: () => void;
}) {
  const en = useI18n().lang === "en";
  const [name, setName] = useState(existing?.name ?? entry.name);
  const [transport, setTransport] = useState<"stdio" | "http">(existing?.transport ?? entry.transport);
  const [target, setTarget] = useState(
    existing
      ? existing.transport === "http"
        ? existing.url ?? ""
        : [existing.command, ...(existing.args ?? [])].filter(Boolean).join(" ")
      : mcpCatalogTargetText(entry)
  );
  const [authStatus, setAuthStatus] = useState<McpAuthStatusView | undefined>(initialAuthStatus);
  const [bearerDraft, setBearerDraft] = useState("");
  const [envDraft, setEnvDraft] = useState<Record<string, string>>({});
  const [showNpm, setShowNpm] = useState(false);
  const [testing, setTesting] = useState(false);
  const [clearingAuth, setClearingAuth] = useState(false);
  const [testResult, setTestResult] = useState<{ summary: string; tools: string[] } | undefined>(() =>
    initialRuntime?.state === "connected" && initialRuntime.tools
      ? {
          summary: `${existing?.name ?? entry.name}${en ? " · Tools found " : " · 发现工具数 "}${initialRuntime.toolCount ?? initialRuntime.tools.length}`,
          tools: [...initialRuntime.tools]
        }
      : undefined
  );
  const [localError, setLocalError] = useState(initialRuntime?.state === "error" ? mcpIssue(initialRuntime.lastError, en, entry).hint : "");
  const [savedRecord, setSavedRecord] = useState<BotMcpServerConfig | undefined>(existing);
  const auth = mcpAuthBadge(entry.authMode, en);

  useEffect(() => {
    setAuthStatus(initialAuthStatus);
  }, [initialAuthStatus]);

  useEffect(() => {
    if (transport === "http" && target.trim()) {
      void (request("mcp.auth.status", { url: target.trim() }) as Promise<{ status?: McpAuthStatusView }>)
        .then((res) => { if (res?.status) setAuthStatus(res.status); })
        .catch(() => {});
    } else if (savedRecord?.id) {
      void (request("mcp.auth.status", { serverId: savedRecord.id }) as Promise<{ status?: McpAuthStatusView }>)
        .then((res) => { if (res?.status) setAuthStatus(res.status); })
        .catch(() => {});
    }
  }, [transport, target, savedRecord?.id, request]);

  const persistServer = async (): Promise<BotMcpServerConfig> => {
    const parts =
      transport === "stdio" && target.trimStart().startsWith("[")
        ? (JSON.parse(target) as unknown)
        : target.trim().split(/\s+/);
    if (transport === "stdio" && (!Array.isArray(parts) || !parts.length || parts.some((v) => typeof v !== "string"))) {
      throw new Error(en ? "Enter a command or a JSON string array." : "请填写命令或字符串数组。");
    }
    const saved = (await request("user.mcp.save", {
      ...(savedRecord ? { id: savedRecord.id } : {}),
      name: name.trim(),
      transport,
      ...(transport === "http"
        ? { url: target.trim() }
        : { command: (parts as string[])[0], args: (parts as string[]).slice(1) }),
      enabled: true,
      description: en ? entry.description : entry.descriptionZh
    })) as BotMcpServerConfig;
    setSavedRecord(saved);
    onSaved(saved);
    return saved;
  };

  const persistQuickCredentials = async (server: BotMcpServerConfig) => {
    const envPatch: Record<string, string> = {};
    for (const [k, v] of Object.entries(envDraft)) {
      if (v.trim()) envPatch[k] = v.trim();
    }
    if (server.transport === "http" && bearerDraft.trim() && server.url) {
      const res = (await request("mcp.auth.save", {
        url: server.url,
        bearerToken: bearerDraft.trim()
      })) as { status?: McpAuthStatusView };
      if (res?.status) setAuthStatus(res.status);
      setBearerDraft("");
    } else if (server.transport === "stdio" && Object.keys(envPatch).length) {
      const res = (await request("mcp.auth.save", {
        serverId: server.id,
        env: envPatch
      })) as { status?: McpAuthStatusView };
      if (res?.status) setAuthStatus(res.status);
      setEnvDraft({});
    }
  };

  const saveConfigOnly = () =>
    run(async () => {
      setLocalError("");
      setTestResult(undefined);
      const saved = await persistServer();
      await persistQuickCredentials(saved);
    }, en ? `Saved ${name.trim()} to Ocira MCP.` : `已将 ${name.trim()} 保存到全局 MCP。`);

  const connectNow = async () => {
    setTesting(true);
    setLocalError("");
    setTestResult(undefined);
    try {
      const server = await persistServer();
      await persistQuickCredentials(server);
      const connected = (await request("user.mcp.connect", {
        id: server.id,
        presetId: entry.id,
        confirmed: true,
        forceConnect: true
      })) as UserMcpConnectResult;
      if (!connected.connected || connected.needsCredentials) throw new Error("连接失败");
      const tools = [...(connected.tools ?? [])];
      const count = connected.count ?? tools.length;
      const isFigma = entry.id === "figma-remote" || entry.id === "figma-desktop";
      const writeHint = !isFigma
        ? ""
        : tools.includes("use_figma")
          ? en
            ? " · use_figma canvas write available."
            : " · 已发现 use_figma，支持画布写入（需文件编辑权限）。"
          : en
            ? " · No use_figma tool found."
            : " · 未发现 use_figma，仅支持读取。";
      setTestResult({
        summary: server.name + (en ? " · Connected · Tools " : " · 已连接 · 发现工具数 ") + count + writeHint,
        tools
      });
      if (connected.auth) setAuthStatus(connected.auth);
      onSaved(connected.server ?? server);
      onConnected?.(connected);
    } catch (err) {
      setLocalError(mcpIssue(err, en, entry).hint);
    } finally {
      setTesting(false);
    }
  };

  const clearStoredAuth = async () => {
    const authTarget =
      transport === "http" && target.trim()
        ? { url: target.trim() }
        : savedRecord?.id
          ? { serverId: savedRecord.id }
          : null;
    if (!authTarget) return;
    setClearingAuth(true);
    setLocalError("");
    try {
      const res = (await request("mcp.auth.clear", { ...authTarget, scope: "all" })) as { status?: McpAuthStatusView };
      if (res?.status) setAuthStatus(res.status);
      setTestResult(undefined);
    } catch (err) {
      setLocalError(en ? "Could not clear the saved credentials." : "清除凭证失败，请重试。");
    } finally {
      setClearingAuth(false);
    }
  };

  const isCredentialsPreset = entry.authMode === "credentials";
  const needsOAuthAuthorize =
    transport === "http" && Boolean(entry.oauthDcr) && !authStatus?.hasOAuthToken && !authStatus?.hasBearerToken;
  const hasAnyCredentialDraft = Boolean(
    bearerDraft.trim() || Object.values(envDraft).some((v) => v.trim())
  );
  const hasStoredAuth = Boolean(
    authStatus?.hasOAuthToken || authStatus?.hasBearerToken || authStatus?.envKeys.length
  );
  const liveStatus: ExtensionStatus = testing
    ? "connecting"
    : testResult
      ? "running"
      : localError
        ? "error"
        : savedRecord
          ? userMcpExtensionStatus(savedRecord, entry, initialRuntime, authStatus)
          : "disconnected";
  const blockerMessage = mcpBlockerText(blocker, en);

  const primaryLabel = testing
    ? en ? "Connecting…" : "正在连接…"
    : isCredentialsPreset
      ? hasAnyCredentialDraft || !hasStoredAuth
        ? en ? "Save & Auto-Connect" : "保存并自动连接"
        : en ? "Test connection" : "重新测试连接"
      : needsOAuthAuthorize
        ? en ? "One-click Browser Sign-in" : "一键浏览器授权并连接"
        : savedRecord
          ? en ? "Test connection" : "重新测试连接"
          : en ? "Auto-Connect" : "一键自动连接";

  return (
    <div className="grid gap-3.5 text-[13px]">
      {onBack && (
        <div>
          <Button disabled={busy || testing} onClick={onBack}>
            {en ? "← Back to directory" : "← 返回主流 MCP 列表"}
          </Button>
        </div>
      )}

      <div className="oc-extension-summary">
        <PluginState status={liveStatus} title={localError || undefined} />
        <span className="oc-mcp-badge" data-tone={auth.tone}>{auth.label}</span>
        <span>{entry.vendor}</span>
        {onToggle && (
          <Switch
            label={en ? entry.name : entry.nameZh}
            checked={testing || Boolean(savedRecord?.enabled)}
            disabled={busy || testing}
            onChange={(next) => {
              if (next) void connectNow();
              else onToggle(false);
            }}
          />
        )}
      </div>

      <p className="m-0 text-xs leading-relaxed text-fg-muted">{en ? entry.description : entry.descriptionZh}</p>

      {blockerMessage && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-bg px-3 py-2 text-xs text-fg" role="alert">
          <span>{blockerMessage}</span>
          <Button onClick={() => openSettings("configuration")}>{en ? "Open settings" : "打开设置"}</Button>
        </div>
      )}

      {!isCredentialsPreset && <Note>{en ? entry.setupHint : entry.setupHintZh}</Note>}

      {/* Credentials-required MCPs: show only the needed token / env key(s) cleanly */}
      {isCredentialsPreset && transport === "http" && (
        <div className="space-y-2 rounded-xl bg-subtle p-3">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 font-medium text-fg">
              <KeyRound size={13} />
              {en ? (entry.bearerHint ?? "Access Token / PAT") : (entry.bearerHintZh ?? "访问令牌（仅存本机 0600 凭证库）")}
            </span>
            {authStatus?.hasBearerToken && (
              <span className="oc-mcp-badge" data-tone="connected">
                {en ? "Saved " : "已保存 "}
                {authStatus.bearerHint ?? "••••"}
              </span>
            )}
          </div>
          <input
            type="password"
            autoComplete="off"
            className={fieldClass}
            disabled={busy || testing}
            value={bearerDraft}
            onChange={(e) => setBearerDraft(e.target.value)}
            placeholder={
              authStatus?.hasBearerToken
                ? en ? "Saved — leave blank to keep, or paste new token" : "已保存凭证，留空直接连接或粘贴新令牌替换"
                : en ? "Paste token (stored locally with 0600 permissions)" : "粘贴令牌后点击下方即可自动连接（仅存本机 0600 凭证库）"
            }
          />
        </div>
      )}

      {isCredentialsPreset && transport === "stdio" && !!entry.envFields?.length && (
        <div className="space-y-2 rounded-xl bg-subtle p-3">
          <div className="inline-flex items-center gap-1.5 text-xs font-medium text-fg">
            <KeyRound size={13} />
            {en ? "Required credentials (0600 local vault)" : "填写连接凭证（仅存本机 0600 安全凭证库）"}
          </div>
          {entry.envFields.map((item) => {
            const saved = authStatus?.envKeys.includes(item.key);
            return (
              <label key={item.key} className="grid gap-1 text-xs text-fg-muted">
                <span>
                  {en ? item.label : item.labelZh} <code className="text-[10.5px]">{item.key}</code>
                </span>
                <input
                  type={item.secret === false ? "text" : "password"}
                  autoComplete="off"
                  className={fieldClass}
                  disabled={busy || testing}
                  value={envDraft[item.key] ?? ""}
                  onChange={(e) => setEnvDraft((prev) => ({ ...prev, [item.key]: e.target.value }))}
                  placeholder={saved ? (en ? "Saved — leave blank to keep" : "已保存（留空保持不变）") : item.placeholder ?? item.key}
                />
              </label>
            );
          })}
        </div>
      )}

      {/* OAuth / stored auth summary bar for non-credentials presets */}
      {!isCredentialsPreset && hasStoredAuth && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-subtle px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            {authStatus?.hasOAuthToken && (
              <span className="oc-mcp-badge" data-tone={authStatus.oauthExpired ? "cred" : "connected"}>
                <ShieldCheck size={11} />
                {authStatus.oauthExpired
                  ? en ? "OAuth expired (auto-refresh)" : "OAuth 已过期（自动续期）"
                  : en ? "OAuth signed in" : "OAuth 已授权"}
              </span>
            )}
            {authStatus?.hasBearerToken && (
              <span className="oc-mcp-badge" data-tone="connected">
                {en ? "Token " : "令牌 "}
                {authStatus.bearerHint ?? "••••"}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={busy || testing || clearingAuth}
            className="oc-button oc-button--compact text-red"
            onClick={() => void clearStoredAuth()}
          >
            <LogOut size={11} />
            {en ? "Sign out" : "清除授权"}
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          disabled={
            busy ||
            testing ||
            !name.trim() ||
            !target.trim() ||
            Boolean(blocker) ||
            (isCredentialsPreset && !hasStoredAuth && !hasAnyCredentialDraft)
          }
          onClick={() => void connectNow()}
        >
          {testing ? <Loader2 size={13} className="animate-spin" /> : null}
          {primaryLabel}
        </Button>
        {isCredentialsPreset && hasStoredAuth && (
          <Button disabled={busy || testing || clearingAuth} onClick={() => void clearStoredAuth()}>
            <LogOut size={12} />
            {en ? "Clear token" : "清除凭证"}
          </Button>
        )}
        <a
          href={entry.docsUrl}
          target="_blank"
          rel="noreferrer"
          className="ml-auto inline-flex items-center gap-1 text-xs text-fg-muted hover:text-fg"
        >
          {en ? "Docs" : "官方文档"}
          <ExternalLink size={12} />
        </a>
      </div>

      {localError && (
        <div role="alert">
          <Note tone="err">{localError}</Note>
        </div>
      )}

      {testResult && (
        <div className="rounded-xl bg-subtle p-3 text-xs text-fg">
          <div role="status" className="font-medium">{testResult.summary}</div>
          {!!testResult.tools.length && (
            <details className="mt-2">
              <summary className="cursor-pointer text-fg-muted">{en ? "Available tools" : "可用工具列表"}</summary>
              <div className="mt-1.5 max-h-36 overflow-auto whitespace-pre-wrap font-code text-[11px] text-fg-muted">
                {testResult.tools.join("\n")}
              </div>
            </details>
          )}
        </div>
      )}

      {/* Technical parameters collapsed by default — no manual form clutter */}
      <details className="settings-fold">
        <summary>
          <ChevronRight size={14} />
          {en ? "Advanced settings (endpoint, transport, custom OAuth Client ID)" : "高级配置（自定义名称、协议、地址与 OAuth Client ID）"}
        </summary>
        <div className="mt-3 grid gap-3">
          <label className="grid gap-1.5 text-xs text-fg-muted">
            {en ? "Service name" : "服务名称"}
            <input className={fieldClass} value={name} disabled={busy || testing} onChange={(e) => setName(e.target.value)} />
          </label>

          <div className="oc-mcp-segments" role="group" aria-label={en ? "Transport" : "传输协议"}>
            {(["stdio", "http"] as const).map((kind) => (
              <button
                type="button"
                key={kind}
                aria-pressed={kind === transport}
                disabled={busy || testing}
                className="font-code"
                onClick={() => setTransport(kind)}
              >
                {kind}
              </button>
            ))}
          </div>

          <label className="grid gap-1.5 text-xs text-fg-muted">
            {transport === "http" ? "Streamable HTTP URL" : en ? "Command and arguments" : "启动命令与参数"}
            <textarea
              rows={2}
              className={fieldClass + " resize-y font-code text-xs"}
              value={target}
              disabled={busy || testing}
              onChange={(e) => setTarget(e.target.value)}
            />
          </label>

          <McpAuthVaultPanel
            transport={transport}
            url={transport === "http" ? target : undefined}
            serverId={savedRecord?.id}
            preset={entry}
            initialStatus={authStatus}
            request={request}
            disabled={busy || testing}
            onStatusChange={setAuthStatus}
          />

          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={busy || testing || !name.trim() || !target.trim()}
              onClick={() => void saveConfigOnly()}
            >
              {savedRecord ? (en ? "Save changes" : "保存更改") : (en ? "Save without connecting" : "仅保存配置")}
            </Button>
            {entry.npmPackage && onInstalledNpm && (
              <Button disabled={busy || testing} onClick={() => setShowNpm((v) => !v)}>
                <Package size={13} />
                {en ? "Managed npm install" : "受管 npm 安全安装"}
              </Button>
            )}
          </div>

          {showNpm && entry.npmPackage && onInstalledNpm && (
            <div className="rounded-xl bg-subtle p-3">
              <NpmInstallForm
                preset={{ name: entry.npmPackage, version: "", registry: "https://registry.npmjs.org" }}
                busy={busy}
                run={run}
                request={request}
                installed={onInstalledNpm}
              />
            </div>
          )}
        </div>
      </details>
    </div>
  );
}
