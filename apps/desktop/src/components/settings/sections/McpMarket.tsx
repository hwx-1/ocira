import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Check, ExternalLink, KeyRound, Loader2, LogOut, Package, Search, ShieldCheck } from "lucide-react";
import {
  MAINSTREAM_MCP_CATALOG,
  MCP_CATALOG_CATEGORIES,
  mcpCatalogTargetText,
  type BotMcpServerConfig,
  type MainstreamMcpEntry,
  type McpAuthStatusView,
  type McpCatalogAuthMode,
  type McpCatalogCategory
} from "@myagent/protocol-sdk";
import { useI18n } from "../../../lib/i18n";
import { McpBrandIcon } from "../../McpIcon";
import { Button, Note } from "../primitives";
import { NpmInstallForm } from "./NpmInstallForm";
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

export function mcpAuthBadge(mode: McpCatalogAuthMode, en: boolean): { label: string; tone: string } {
  switch (mode) {
    case "oauth":
      return { label: en ? "OAuth 2.1" : "OAuth 登录", tone: "oauth" };
    case "none":
      return { label: en ? "No auth" : "免密直连", tone: "free" };
    case "local":
      return { label: en ? "Local" : "本地运行", tone: "local" };
    case "credentials":
      return { label: en ? "Token / Key" : "需凭证", tone: "cred" };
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
  onSelect,
  compact = false,
  showSearch = false
}: {
  query?: string;
  configuredIds: ReadonlySet<string>;
  onSelect: (entry: MainstreamMcpEntry) => void;
  compact?: boolean;
  showSearch?: boolean;
}) {
  const en = useI18n().lang === "en";
  const [category, setCategory] = useState<McpMarketFilter>("all");
  const [localQuery, setLocalQuery] = useState("");
  const effectiveQuery = showSearch ? localQuery : query;
  const rows = useMemo(() => filterMainstreamMcp(effectiveQuery, category), [effectiveQuery, category]);

  return (
    <section className={compact ? "space-y-3" : "oc-mcp-market"} data-mcp-market>
      {!compact && (
        <div className="oc-mcp-market-head">
          <h3>{en ? "Mainstream MCP Directory" : "主流 MCP 服务目录"}</h3>
          <span>
            {en
              ? `${rows.length} official & popular integrations · Ready for Ocira`
              : `共 ${rows.length} 款主流 MCP · 适配 Ocira 对话、任务与 Bot`}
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
          {en ? "No matching mainstream MCP services." : "没有匹配的主流 MCP 服务。"}
        </div>
      ) : (
        <ul className="oc-mcp-market-grid">
          {rows.map((entry) => {
            const configured = configuredIds.has(entry.id);
            const auth = mcpAuthBadge(entry.authMode, en);
            return (
              <li key={entry.id}>
                <button
                  type="button"
                  className="oc-mcp-market-card"
                  data-mcp-preset={entry.id}
                  data-configured={configured}
                  onClick={() => onSelect(entry)}
                >
                  <McpBrandIcon brand={entry.brand} size={compact ? 36 : 42} />
                  <span className="oc-mcp-market-copy">
                    <span className="oc-mcp-market-title">
                      <strong>{en ? entry.name : entry.nameZh}</strong>
                      {configured && (
                        <span className="oc-mcp-badge" data-tone="connected">
                          <Check size={11} />
                          {en ? "Added" : "已接入"}
                        </span>
                      )}
                    </span>
                    <span className="oc-mcp-market-desc">{en ? entry.description : entry.descriptionZh}</span>
                    <span className="oc-mcp-market-meta">
                      <span className="oc-mcp-badge" data-tone={auth.tone}>{auth.label}</span>
                      <span>{entry.vendor}</span>
                      <span className="font-code">{entry.transport}</span>
                    </span>
                  </span>
                </button>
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
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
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
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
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
            ? en ? "Optional Bearer Token (leave empty to use 1-click browser OAuth)" : "可选访问令牌（留空即可点击下方直接唤起浏览器 OAuth 登录）"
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
  busy,
  blocker,
  run,
  request,
  onSaved,
  onInstalledNpm,
  onBack
}: {
  entry: MainstreamMcpEntry;
  existing?: BotMcpServerConfig;
  initialAuthStatus?: McpAuthStatusView;
  busy: boolean;
  blocker?: string;
  run: (action: () => Promise<unknown>, success?: string) => Promise<void>;
  request: PluginRpcRequest;
  onSaved: (server: BotMcpServerConfig) => void;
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
  const [showNpm, setShowNpm] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ summary: string; tools: string[] }>();
  const [localError, setLocalError] = useState("");
  const [savedRecord, setSavedRecord] = useState<BotMcpServerConfig | undefined>(existing);
  const auth = mcpAuthBadge(entry.authMode, en);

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

  const save = () =>
    run(async () => {
      setLocalError("");
      setTestResult(undefined);
      await persistServer();
    }, en ? `Saved ${name.trim()} to Ocira MCP.` : `已将 ${name.trim()} 接入 Ocira 全局 MCP。`);

  const inspect = async (overrideRecord?: BotMcpServerConfig) => {
    setTesting(true);
    setLocalError("");
    setTestResult(undefined);
    try {
      const targetServer = overrideRecord ?? savedRecord ?? (await persistServer());
      const found = (await request("user.mcp.inspect", { id: targetServer.id })) as { count: number; tools: string[] };
      const isFigma = entry.id === "figma-remote" || entry.id === "figma-desktop";
      const writeHint = !isFigma
        ? ""
        : found.tools.includes("use_figma")
          ? en
            ? " · use_figma canvas write available."
            : " · 已发现 use_figma，支持画布写入（需文件编辑权限）。"
          : en
            ? " · No use_figma tool found."
            : " · 未发现 use_figma，仅支持读取。";
      setTestResult({
        summary: targetServer.name + (en ? " · Tools found " : " · 发现工具数 ") + found.count + writeHint,
        tools: found.tools
      });
      if (targetServer.transport === "http" && targetServer.url) {
        const res = (await request("mcp.auth.status", { url: targetServer.url }).catch(() => undefined)) as { status?: McpAuthStatusView } | undefined;
        if (res?.status) setAuthStatus(res.status);
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const needsOAuthAuthorize =
    transport === "http" && Boolean(entry.oauthDcr) && !authStatus?.hasOAuthToken && !authStatus?.hasBearerToken;

  return (
    <div className="grid gap-3.5 text-[13px]">
      {onBack && (
        <div>
          <Button disabled={busy || testing} onClick={onBack}>
            {en ? "← Back to directory" : "← 返回主流 MCP 目录"}
          </Button>
        </div>
      )}
      <div className="flex items-start gap-3">
        <McpBrandIcon brand={entry.brand} size={44} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-[15px] text-fg">{en ? entry.name : entry.nameZh}</strong>
            <span className="oc-mcp-badge" data-tone={auth.tone}>{auth.label}</span>
            <span className="text-xs text-fg-muted">{entry.vendor}</span>
          </div>
          <p className="m-0 mt-1 text-xs leading-relaxed text-fg-muted">{en ? entry.description : entry.descriptionZh}</p>
        </div>
      </div>

      <Note>{en ? entry.setupHint : entry.setupHintZh}</Note>

      <label className="grid gap-1.5 text-xs text-fg-muted">
        {en ? "Service name" : "服务名称"}
        <input className={fieldClass} value={name} disabled={busy || testing} onChange={(e) => setName(e.target.value)} />
      </label>

      <div className="team-segments">
        {(["stdio", "http"] as const).map((kind) => (
          <button
            type="button"
            key={kind}
            aria-pressed={kind === transport}
            disabled={busy || testing}
            className={"flex-1 rounded py-1 font-code text-xs " + (kind === transport ? "bg-active text-fg" : "hover:bg-hover")}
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
          variant="primary"
          disabled={busy || testing || !name.trim() || !target.trim() || Boolean(blocker)}
          onClick={() => void inspect()}
        >
          {testing ? <Loader2 size={13} className="animate-spin" /> : null}
          {needsOAuthAuthorize
            ? en ? "Authorize in Browser & Test" : "浏览器授权并测试"
            : savedRecord
              ? en ? "Test connection" : "测试连接"
              : en ? "Connect & Test" : "接入并测试"}
        </Button>
        <Button
          disabled={busy || testing || !name.trim() || !target.trim()}
          onClick={() => void save()}
        >
          {savedRecord
            ? en ? "Update config" : "保存更改"
            : en ? "Save only" : "仅保存配置"}
        </Button>
        {entry.npmPackage && onInstalledNpm && (
          <Button disabled={busy || testing} onClick={() => setShowNpm((v) => !v)}>
            <Package size={13} />
            {en ? "Managed npm install" : "受管 npm 安全安装"}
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
  );
}
