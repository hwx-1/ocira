import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Loader2, LogOut, Plus, RefreshCw, Settings2 } from "lucide-react";
import type { PlatformChoice, PlatformAuth, PlatformQuota, PlatformStatus } from "@myagent/protocol-sdk";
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
        setExpired(!!status.requiresLogin);
        if (!status.requiresLogin) setDismissed(false);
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

export function PlatformForm({ status, busy, channels, resetChannels, run, cancel }: {
  status?: PlatformStatus; busy: boolean; channels: PlatformChoice[];
  resetChannels: () => void; run: Run; cancel: () => void;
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
  const rename = status?.linked && status.authMethod === method && status.apiOrigin === apiOrigin &&
    status.webOrigin === webOrigin && status.platformName !== platformName && !apiKey;
  const configured = !!(platformName && apiOrigin && (keyed || webOrigin));
  const ready = configured && (rename || (keyed ? !!apiKey.trim() : !channels.length || !!channelId));
  function clearAuth() {
    setChannelId("");
    setApiKey("");
    resetChannels();
  }
  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ready || busy) return;
    if (rename) return void run("rename", { platformName });
    if (keyed) {
      void run("connectKey", { platformName, apiOrigin, apiKey: apiKey.trim() });
      setApiKey("");
    } else void run("login", { platformName, apiOrigin, webOrigin, channelId });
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
        {t(status?.linked && !rename ? "platform.switchHint" : "platform.privacy")}
      </p>
      <Button disabled={busy} onClick={cancel}>{t("platform.cancel")}</Button>
      {!status?.linked && <Button disabled={!configured || busy || !!apiKey}
        onClick={() => void run("configure", { platformName, apiOrigin, webOrigin, authMethod: method })}>
        {t("platform.save")}
      </Button>}
      <Button variant="primary" type="submit" disabled={!ready || busy}>
        {t(rename ? "platform.rename" : keyed ? "platform.verify" : "platform.login")}
      </Button>
    </div>
  </form>;
}

export function PlatformAccount({ count, connected }: { count: number; connected: boolean }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<PlatformStatus>();
  const [channels, setChannels] = useState<PlatformChoice[]>([]);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<"read" | Action | null>("read");
  const [error, setError] = useState("");

  function apply(next: PlatformStatus) {
    setStatus(next);
    setError(next.error ?? "");
    setChannels([]);
    setEditing(false);
  }

  useEffect(() => {
    if (!connected) return;
    let active = true;
    setBusy("read");
    void daemonRpc.request<PlatformStatus>("platform.status").then(async current => {
      if (!active) return;
      apply(current);
      if (current.linked && (current.authMethod === "apiKey" || current.corpId || current.error)) {
        setBusy("refresh");
        const next = await daemonRpc.request<PlatformStatus>("platform.refresh");
        if (active) apply(next);
      }
    }).catch(() => { if (active) setError(t("platform.accessError")); })
      .finally(() => { if (active) setBusy(null); });
    return () => { active = false; };
  }, [connected]);

  useEffect(() => {
    if (!connected || !status?.linked || busy) return;
    let active = true;
    const off = daemonRpc.onEvent(event => {
      if (event.type !== "models.updated") return;
      void daemonRpc.request<PlatformStatus>("platform.status").then(next => {
        if (active && !next.linked) apply(next);
      }).catch(() => undefined);
    });
    return () => { active = false; off(); };
  }, [connected, status?.linked, busy]);

  const disabled = !!busy || !connected;
  const run: Run = async (kind, params = {}) => {
    if (disabled) return;
    setError("");
    setBusy(kind);
    try {
      // A failed first login should not lose the settings or persist an unverified API key.
      if (!status?.linked && (kind === "login" || kind === "connectKey") && !channels.length) {
        const profile = await daemonRpc.request<PlatformStatus>("platform.configure", {
          platformName: params.platformName, apiOrigin: params.apiOrigin, webOrigin: params.webOrigin ?? "",
          authMethod: kind === "login" ? "lark" : "apiKey"
        });
        setStatus(profile);
      }
      const next = kind === "login"
        ? await invoke<PlatformStatus | { channels: PlatformChoice[] }>("platform_login", { options: params })
        : await daemonRpc.request<PlatformStatus>("platform." + kind, params);
      if ("channels" in next) setChannels(next.channels);
      else apply(next);
    } catch (err) {
      setError((err instanceof Error ? err.message : String(err)).replace(/^Error: /, ""));
    } finally { setBusy(null); }
  };
  function toggle() {
    setError(status?.error ?? "");
    setChannels([]);
    setEditing(!editing);
  }

  const linked = status?.linked;
  const corp = status?.organizations.find(item => item.id === status.corpId);
  const summary = status?.quota?.summary;
  const details = [status?.member, corp?.name].filter(Boolean).join(" · ") || status?.apiOrigin.replace(/^https:\/\//, "");
  return <div className="grid gap-4 text-xs leading-relaxed text-fg-muted [&_p]:m-0" aria-busy={!!busy}>
    <div>
      <h3 className="m-0 mb-1 text-sm font-semibold text-fg">{t("platform.account")}</h3>
      <p>{t("platform.intro")}</p>
    </div>
    <div className="grid gap-3 rounded-xl border border-line bg-subtle/30 p-4">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="m-0 max-w-[35%] truncate text-[13px] font-semibold text-fg" title={status?.platformName}>
          {status?.platformName || t("platform.unconfigured")}
        </h3>
        {status?.platformName && <span className="text-fg-muted">
          {status.authMethod === "apiKey" ? "API Key" : "Lark"} · {linked ? t("platform.models", { count }) : t("platform.disconnected")}
        </span>}
        <span className="min-w-0 flex-1 truncate" title={status?.apiOrigin}>{details || t("platform.empty")}</span>
        {busy && connected && <span role="status" className="flex items-center gap-1">
          <Loader2 className="motion-safe:animate-spin" size={13} />
          {t(busy === "read" ? "platform.read" : busy === "login" ? "platform.wait" : "platform.sync")}
        </span>}
        {!editing && <>
          {linked && <button type="button" className="oc-button oc-button--icon size-7" disabled={disabled}
            title={t("platform.refresh")} aria-label={t("platform.refresh")} onClick={() => void run("refresh")}><RefreshCw size={14} /></button>}
          <button type="button" className={action} disabled={disabled} onClick={toggle}>
            {status?.platformName ? <Settings2 size={14} /> : <Plus size={14} />}
            {t(linked ? "platform.manage" : status?.requiresLogin ? "platform.reauth" : status?.platformName ? "platform.edit" : "platform.configure")}
          </button>
          {linked && <button type="button" className="oc-button oc-button--icon size-7" disabled={disabled}
            title={t("platform.logout")} aria-label={t("platform.logout")} onClick={() => void run("logout")}><LogOut size={14} /></button>}
        </>}
      </div>
      {error && <p role="alert" className="text-red">{error}</p>}
      {status?.storageWarning && <p role="alert" className="text-amber">{status.storageWarning}{" "}
        {!editing && <button type="button" className="underline" disabled={disabled} onClick={() => void run("refresh")}>{t("platform.retry")}</button>}
      </p>}
      {editing ? <PlatformForm status={status} busy={disabled} channels={channels}
        resetChannels={() => setChannels([])} run={run} cancel={toggle} /> : linked && status.authMethod === "lark" && <>
        {status.organizations.length > 0 && (!corp || status.organizations.length > 1) &&
          <label className="flex items-center gap-2">
            <span className="shrink-0">{t("platform.company")}</span>
            <select className={INPUT_CLASS} value={status.corpId ?? ""} disabled={disabled}
              onChange={e => void run("refresh", { corpId: e.target.value })}>
              <option value="" disabled>{t("platform.chooseCompany")}</option>
              {status.organizations.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>}
        {corp && <PlatformUsage quota={status.quota} />}
        {summary && <p className="text-fg-faint">{t("platform.tokens", {
          calls: summary.month_calls, tokens: summary.month_tokens.toLocaleString(), cost: summary.month_cost
        })}</p>}
      </>}
    </div>
    {!editing && (status?.platformName || status?.storageWarning) && <div className="flex flex-wrap items-center justify-between gap-3">
      <p>{t("platform.removeHint")}</p>
      <DangerConfirm label={t("platform.remove")} confirmLabel={t("platform.removeConfirm")}
        onConfirm={() => void run("forget")} disabled={disabled} />
    </div>}
  </div>;
}
