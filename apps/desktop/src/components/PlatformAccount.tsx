import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Loader2, LogOut, Plus, RefreshCw, Settings2 } from "lucide-react";
import type {
  PlatformAccountStatus,
  PlatformAuth,
  PlatformChoice,
  PlatformQuota,
  PlatformStatus
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { useI18n } from "../lib/i18n";
import { Button, DangerConfirm, INPUT_CLASS } from "./settings/primitives";

const action = "oc-button oc-button--subtle shrink-0 px-2.5 py-1.5 text-xs";

/** Startup and in-flight 401s also need a visible way back to login outside model management. */
export function PlatformNotice({ openModels }: { openModels: () => void }) {
  const { t } = useI18n();
  const [expired, setExpired] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let seq = 0;
    const read = () => {
      const request = ++seq;
      void daemonRpc.request<PlatformStatus>("platform.status").then(status => {
        if (request !== seq) return;
        const needsLogin = Boolean(status.requiresLogin || status.accounts?.some(acc => acc.requiresLogin));
        setExpired(needsLogin);
        if (!needsLogin) setDismissed(false);
      }).catch(() => undefined);
    };
    read();
    const off = daemonRpc.onEvent(event => { if (event.type === "models.updated") read(); });
    return () => { seq++; off(); };
  }, []);
  if (!expired || dismissed) return null;
  return <div role="alert" className="oc-dialog-surface fixed top-12 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 px-4 py-2 text-xs text-fg">
    {t("platform.expired")}
    <button className={action} onClick={openModels}>{t("platform.reauth")}</button>
    <button className={action} onClick={() => setDismissed(true)}>{t("platform.later")}</button>
  </div>;
}

export function PlatformUsage({ quota }: { quota?: PlatformQuota }) {
  const { t } = useI18n();
  if (!quota) return <p>{t("platform.noQuota")}</p>;
  if (quota.unlimited) return <p>{t("platform.unlimited")}</p>;
  return <div className="grid gap-1.5 tabular-nums">
    {quota.periods.filter(item => !item.unlimited).map(item => (
      <div key={item.period} className="flex flex-wrap items-center gap-2">
        <span>{t("platform." + item.period)} {t("platform.spent", { amount: item.consumed })}</span>
        <span className="h-1.5 min-w-12 flex-1 overflow-hidden rounded-full bg-active" aria-hidden="true">
          <span className={`block h-full rounded-full ${item.exceeded ? "bg-red" : "bg-green"}`}
            style={{ width: Math.min(100, Math.max(0, item.percent)) + "%" }} />
        </span>
        <span className={item.exceeded ? "text-red" : "text-fg"}>{item.exceeded ? t("platform.exceeded") : t("platform.left", { amount: item.remaining ?? "—" })}</span>
      </div>
    ))}
  </div>;
}

export function suggestedWebsite(api: string) {
  try {
    const url = new URL(api);
    if (url.protocol !== "https:" || url.username || url.password) return "";
    url.hostname = url.hostname.replace(/^api\./, "");
    return url.origin;
  } catch { return ""; }
}

type Action = "configure" | "forget" | "login" | "connectKey" | "rename" | "logout" | "refresh";
type Run = (action: Action, params?: Record<string, string>) => Promise<void>;

export function PlatformForm({ status, accountId, createNew, busy, channels, resetChannels, run, cancel }: {
  status?: PlatformStatus | PlatformAccountStatus;
  accountId?: string;
  createNew?: boolean;
  busy: boolean;
  channels: PlatformChoice[];
  resetChannels: () => void;
  run: Run;
  cancel: () => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(status?.platformName ?? "");
  const [method, setMethod] = useState<PlatformAuth>(status?.authMethod ?? "lark");
  const [address, setAddress] = useState(status?.apiOrigin ?? "");
  const [website, setWebsite] = useState<string | undefined>(status?.webOrigin || undefined);
  const [channelId, setChannelId] = useState("");
  const [apiKey, setApiKey] = useState("");
  const keyed = method === "apiKey";
  const webOrigin = keyed ? "" : website ?? suggestedWebsite(address);
  const platformName = name.trim();
  const apiOrigin = address.trim();
  const rename = !createNew && status?.linked && status.authMethod === method && status.apiOrigin === apiOrigin &&
    status.webOrigin === webOrigin && status.platformName !== platformName && !apiKey;
  const configured = !!(platformName && apiOrigin && (keyed || webOrigin));
  const ready = configured && (rename || (keyed ? !!apiKey.trim() : !channels.length || !!channelId));

  function scopeParams(extra: Record<string, string>): Record<string, string> {
    return {
      ...extra,
      ...(accountId ? { accountId } : {}),
      ...(createNew ? { createNew: "true" } : {})
    };
  }

  function clearAuth() {
    setChannelId("");
    setApiKey("");
    resetChannels();
  }
  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ready || busy) return;
    if (rename) return void run("rename", scopeParams({ platformName }));
    if (keyed) {
      void run("connectKey", scopeParams({ platformName, apiOrigin, apiKey: apiKey.trim() }));
      setApiKey("");
    } else void run("login", scopeParams({ platformName, apiOrigin, webOrigin, channelId }));
  }
  return <form onSubmit={submit} className="grid gap-2.5 border-t border-line pt-3" autoComplete="off">
    <fieldset disabled={busy} className="m-0 flex items-center gap-3 border-0 p-0">
      <legend className="sr-only">{t("platform.method")}</legend>
      <div className="inline-flex gap-0.5 rounded-lg bg-active p-0.5">
        {(["lark", "apiKey"] as const).map(value => (
          <button key={value} type="button" aria-pressed={value === method}
            className={`rounded-md px-3 py-1 text-xs ${method === value ? "bg-surface font-medium text-fg shadow-sm" : "text-fg-muted hover:text-fg"}`}
            onClick={() => {
              if (method === value) return;
              clearAuth();
              setMethod(value);
              setAddress("");
              setWebsite(undefined);
            }}>{value === "lark" ? "Lark" : "API Key"}</button>
        ))}
      </div>
      <span className="text-[11.5px] leading-snug text-fg-muted">{t(keyed ? "platform.keyHelp" : "platform.larkHelp")}</span>
    </fieldset>
    <div className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[1fr_1.45fr_1.45fr]">
      <label className="grid min-w-0 gap-1">{t("platform.name")}
        <input className={INPUT_CLASS} disabled={busy} autoFocus required maxLength={48} value={name}
          placeholder={t("platform.namePlaceholder")} onChange={e => setName(e.target.value)} />
      </label>
      <label className="grid min-w-0 gap-1">{t("platform.api")}
        <input className={INPUT_CLASS} type="url" required disabled={busy} spellCheck={false} value={address}
          placeholder={keyed ? "https://api.example.com/v1" : "https://api.example.com"}
          onChange={e => { clearAuth(); setWebsite(undefined); setAddress(e.target.value); }} />
      </label>
      {keyed ? <label className="grid min-w-0 gap-1">API Key
        <input className={INPUT_CLASS} type="password" autoComplete="new-password" disabled={busy} required={!rename}
          spellCheck={false} value={apiKey} placeholder={t("platform.keyHint")} onChange={e => setApiKey(e.target.value)} />
      </label> : <label className="grid min-w-0 gap-1">{t("platform.web")}
        <input className={INPUT_CLASS} type="url" required disabled={busy} spellCheck={false} value={webOrigin}
          placeholder="https://example.com" onChange={e => { clearAuth(); setWebsite(e.target.value); }} />
      </label>}
    </div>
    {!keyed && !!channels.length && <select aria-label={t("platform.channel")} value={channelId} disabled={busy}
      onChange={e => setChannelId(e.target.value)} className={INPUT_CLASS}>
      <option value="" disabled>{t("platform.channel")}</option>
      {channels.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
    </select>}
    <div className="flex flex-wrap items-center justify-end gap-2">
      <p className="mr-auto min-w-40 flex-1 text-[11px] text-fg-faint">
        {t(status?.linked && !rename && !createNew ? "platform.switchHint" : "platform.privacy")}
      </p>
      <Button disabled={busy} onClick={cancel}>{t("platform.cancel")}</Button>
      {(!status?.linked || createNew) && <Button disabled={!configured || busy || !!apiKey}
        onClick={() => void run("configure", scopeParams({ platformName, apiOrigin, webOrigin, authMethod: method }))}>
        {t("platform.save")}
      </Button>}
      <Button variant="primary" type="submit" disabled={!ready || busy}>
        {t(rename ? "platform.rename" : keyed ? "platform.verify" : "platform.login")}
      </Button>
    </div>
  </form>;
}

function normalizeAccounts(status?: PlatformStatus): PlatformAccountStatus[] {
  if (!status) return [];
  if (status.accounts) return status.accounts;
  if (status.platformName || status.linked || status.requiresLogin) {
    return [{
      id: status.id ?? "default",
      platformName: status.platformName,
      authMethod: status.authMethod,
      apiOrigin: status.apiOrigin,
      webOrigin: status.webOrigin,
      linked: status.linked,
      organizations: status.organizations,
      corpId: status.corpId,
      member: status.member,
      quota: status.quota,
      requiresLogin: status.requiresLogin,
      storageWarning: status.storageWarning,
      error: status.error
    }];
  }
  return [];
}

export function PlatformAccount({
  count,
  countsByAccount,
  connected
}: {
  count: number;
  countsByAccount?: Record<string, number>;
  connected: boolean;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<PlatformStatus>();
  const [channels, setChannels] = useState<PlatformChoice[]>([]);
  /** null = not editing, "__new__" = adding a new platform account, otherwise account.id */
  const [editingTarget, setEditingTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState<"read" | Action | null>("read");
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [error, setError] = useState("");

  function apply(next: PlatformStatus) {
    setStatus(next);
    setError(next.error ?? "");
    setChannels([]);
    setEditingTarget(null);
  }

  useEffect(() => {
    if (!connected) return;
    let active = true;
    setBusy("read");
    void daemonRpc.request<PlatformStatus>("platform.status").then(async current => {
      if (!active) return;
      apply(current);
      const list = normalizeAccounts(current);
      const hasRefreshable = list.some(acc => acc.linked && (acc.authMethod === "apiKey" || acc.corpId || acc.error));
      if (hasRefreshable) {
        setBusy("refresh");
        const next = await daemonRpc.request<PlatformStatus>("platform.refresh");
        if (active) apply(next);
      }
    }).catch(() => { if (active) setError(t("platform.accessError")); })
      .finally(() => { if (active) setBusy(null); });
    return () => { active = false; };
  }, [connected]);

  useEffect(() => {
    const accounts = normalizeAccounts(status);
    if (!connected || !accounts.some(a => a.linked) || busy) return;
    let active = true;
    const off = daemonRpc.onEvent(event => {
      if (event.type !== "models.updated") return;
      void daemonRpc.request<PlatformStatus>("platform.status").then(next => {
        if (!active) return;
        const prevLinked = accounts.filter(a => a.linked).length;
        const nextLinked = normalizeAccounts(next).filter(a => a.linked).length;
        if (nextLinked !== prevLinked) apply(next);
      }).catch(() => undefined);
    });
    return () => { active = false; off(); };
  }, [connected, status, busy]);

  const disabled = !!busy || !connected;
  const accounts = normalizeAccounts(status);

  const run: Run = async (kind, params = {}) => {
    if (disabled) return;
    setError("");
    setBusy(kind);
    setBusyAccountId(params.accountId ?? (params.createNew ? "__new__" : null));
    try {
      const targetAccount = params.accountId ? accounts.find(a => a.id === params.accountId) : undefined;
      const isNew = params.createNew === "true";
      let nextParams = params;
      // A failed first login should not lose the settings or persist an unverified API key.
      if ((!targetAccount?.linked || isNew) && (kind === "login" || kind === "connectKey") && !channels.length) {
        const profile = await daemonRpc.request<PlatformStatus>("platform.configure", {
          platformName: params.platformName,
          apiOrigin: params.apiOrigin,
          webOrigin: params.webOrigin ?? "",
          authMethod: kind === "login" ? "lark" : "apiKey",
          ...(params.accountId ? { accountId: params.accountId } : {}),
          ...(isNew ? { createNew: true } : {})
        });
        setStatus(profile);
        if (isNew && profile.accounts?.length) {
          const created = profile.accounts[profile.accounts.length - 1];
          if (created?.id) {
            nextParams = { ...params, accountId: created.id };
            delete nextParams.createNew;
          }
        }
      }
      const next = kind === "login"
        ? await invoke<PlatformStatus | { channels: PlatformChoice[] }>("platform_login", { options: nextParams })
        : await daemonRpc.request<PlatformStatus>("platform." + kind, nextParams);
      if ("channels" in next) setChannels(next.channels);
      else apply(next);
    } catch (err) {
      setError((err instanceof Error ? err.message : String(err)).replace(/^Error: /, ""));
    } finally {
      setBusy(null);
      setBusyAccountId(null);
    }
  };

  function openEditor(target: string | null) {
    setError("");
    setChannels([]);
    setEditingTarget(prev => (prev === target ? null : target));
  }

  return <div className="grid gap-4 text-xs leading-relaxed text-fg-muted [&_p]:m-0" aria-busy={!!busy}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <h3 className="m-0 mb-1 text-sm font-semibold text-fg">
          {t("platform.account")}{accounts.length > 0 ? ` (${accounts.length})` : ""}
        </h3>
        <p>{t("platform.intro")}</p>
      </div>
      {editingTarget !== "__new__" && (
        <Button variant="primary" disabled={disabled} onClick={() => openEditor("__new__")}>
          <Plus size={13} aria-hidden />
          {t("platform.configure")}
        </Button>
      )}
    </div>

    {error && <p role="alert" className="text-red">{error}</p>}
    {status?.storageWarning && accounts.length === 0 && (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-subtle/30 p-3">
        <p role="alert" className="text-amber">
          {status.storageWarning}{" "}
          <button type="button" className="underline" disabled={disabled} onClick={() => void run("refresh")}>
            {t("platform.retry")}
          </button>
        </p>
        <DangerConfirm label={t("platform.remove")} confirmLabel={t("platform.removeConfirm")}
          onConfirm={() => void run("forget")} disabled={disabled} />
      </div>
    )}

    {/* 新增平台账号表单 */}
    {editingTarget === "__new__" && (
      <div className="grid gap-3 rounded-xl border border-line bg-subtle/30 p-4" data-platform-new-form>
        <div className="flex items-center justify-between gap-2">
          <h4 className="m-0 text-[13px] font-semibold text-fg">{t("platform.configure")}</h4>
          {busy && connected && busyAccountId === "__new__" && (
            <span role="status" className="flex items-center gap-1">
              <Loader2 className="motion-safe:animate-spin" size={13} />
              {t(busy === "login" ? "platform.wait" : "platform.sync")}
            </span>
          )}
        </div>
        <PlatformForm
          createNew
          busy={disabled}
          channels={channels}
          resetChannels={() => setChannels([])}
          run={run}
          cancel={() => openEditor(null)}
        />
      </div>
    )}

    {/* 空态 */}
    {accounts.length === 0 && editingTarget !== "__new__" && (
      <div className="grid gap-3 rounded-xl border border-line bg-subtle/30 p-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="m-0 text-[13px] font-semibold text-fg">{t("platform.unconfigured")}</h3>
          <span className="min-w-0 flex-1 truncate">{t("platform.empty")}</span>
          {busy && connected && (
            <span role="status" className="flex items-center gap-1">
              <Loader2 className="motion-safe:animate-spin" size={13} />
              {t(busy === "read" ? "platform.read" : "platform.sync")}
            </span>
          )}
          <button type="button" className={action} disabled={disabled} onClick={() => openEditor("__new__")}>
            <Plus size={14} />
            {t("platform.configure")}
          </button>
        </div>
      </div>
    )}

    {/* 已配置的多个平台账号卡片 */}
    {accounts.map((acc) => {
      const isEditing = editingTarget === acc.id;
      const isBusyThis = busy && connected && (busyAccountId === acc.id || (!busyAccountId && (busy === "read" || busy === "refresh")));
      const corp = acc.organizations.find(item => item.id === acc.corpId);
      const summary = acc.quota?.summary;
      const details = [acc.member, corp?.name].filter(Boolean).join(" · ") || acc.apiOrigin.replace(/^https:\/\//, "");
      const modelCount = countsByAccount ? (countsByAccount[acc.id] ?? 0) : (accounts.length === 1 ? count : 0);

      return <div key={acc.id} data-platform-account={acc.id} className="grid gap-3 rounded-xl border border-line bg-subtle/30 p-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="m-0 max-w-[35%] truncate text-[13px] font-semibold text-fg" title={acc.platformName}>
            {acc.platformName || t("platform.unconfigured")}
          </h3>
          <span className="text-fg-muted">
            {acc.authMethod === "apiKey" ? "API Key" : "Lark"} · {acc.linked ? t("platform.models", { count: modelCount }) : t("platform.disconnected")}
          </span>
          <span className="min-w-0 flex-1 truncate" title={acc.apiOrigin}>{details || t("platform.empty")}</span>
          {isBusyThis && <span role="status" className="flex items-center gap-1">
            <Loader2 className="motion-safe:animate-spin" size={13} />
            {t(busy === "read" ? "platform.read" : busy === "login" ? "platform.wait" : "platform.sync")}
          </span>}
          {!isEditing && <>
            {acc.linked && <button type="button" className="oc-button oc-button--icon size-7" disabled={disabled}
              title={t("platform.refresh")} aria-label={t("platform.refresh")}
              onClick={() => void run("refresh", { accountId: acc.id })}><RefreshCw size={14} /></button>}
            <button type="button" className={action} disabled={disabled} onClick={() => openEditor(acc.id)}>
              <Settings2 size={14} />
              {t(acc.linked ? "platform.manage" : acc.requiresLogin ? "platform.reauth" : "platform.edit")}
            </button>
            {acc.linked && <button type="button" className="oc-button oc-button--icon size-7" disabled={disabled}
              title={t("platform.logout")} aria-label={t("platform.logout")}
              onClick={() => void run("logout", { accountId: acc.id })}><LogOut size={14} /></button>}
            <DangerConfirm label={t("platform.remove")} confirmLabel={t("platform.removeConfirm")}
              onConfirm={() => void run("forget", { accountId: acc.id })} disabled={disabled} />
          </>}
        </div>
        {acc.error && <p role="alert" className="text-red">{acc.error}</p>}
        {acc.storageWarning && <p role="alert" className="text-amber">{acc.storageWarning}{" "}
          {!isEditing && <button type="button" className="underline" disabled={disabled}
            onClick={() => void run("refresh", { accountId: acc.id })}>{t("platform.retry")}</button>}
        </p>}
        {isEditing ? <PlatformForm
          status={acc}
          accountId={acc.id}
          busy={disabled}
          channels={channels}
          resetChannels={() => setChannels([])}
          run={run}
          cancel={() => openEditor(null)}
        /> : acc.linked && acc.authMethod === "lark" && <>
          {acc.organizations.length > 0 && (!corp || acc.organizations.length > 1) &&
            <label className="flex items-center gap-2">
              <span className="shrink-0">{t("platform.company")}</span>
              <select className={INPUT_CLASS} value={acc.corpId ?? ""} disabled={disabled}
                onChange={e => void run("refresh", { accountId: acc.id, corpId: e.target.value })}>
                <option value="" disabled>{t("platform.chooseCompany")}</option>
                {acc.organizations.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>}
          {corp && <PlatformUsage quota={acc.quota} />}
          {summary && <p className="text-fg-faint">{t("platform.tokens", {
            calls: summary.month_calls, tokens: summary.month_tokens.toLocaleString(), cost: summary.month_cost
          })}</p>}
        </>}
      </div>;
    })}

    {accounts.length > 0 && !editingTarget && (
      <p className="text-[11px] text-fg-faint">{t("platform.removeHint")}</p>
    )}
  </div>;
}
