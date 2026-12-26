import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Loader2, LogOut, RefreshCw, Settings2 } from "lucide-react";
import type { EvoseChoice, EvoseOrigins, EvoseQuota, EvoseStatus } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";

const field = "oc-field min-w-0 flex-1 px-2 py-1.5 text-xs text-fg";
const action = "oc-button oc-button--subtle shrink-0 px-2.5 py-1.5 text-xs";
const periods: Record<string, string> = { daily: "今日", weekly: "本周", monthly: "本月" };

/** Startup and in-flight 401s also need a visible way back to login outside model management. */
export function EvoseNotice({ openModels }: { openModels: () => void }) {
  const [expired, setExpired] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let seq = 0;
    const read = () => {
      const request = ++seq;
      void daemonRpc.request<EvoseStatus>("evose.status").then(status => {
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
    EvoseAI 登录已失效
    <button className={action} onClick={openModels}>前往模型池重新登录</button>
    <button className={action} onClick={() => setDismissed(true)}>稍后</button>
  </div>;
}

export function EvoseUsage({ quota }: { quota?: EvoseQuota }) {
  if (!quota) return <p>暂时无法读取额度，调用时由企业校验。</p>;
  if (quota.unlimited) return <p>当前方案不限额</p>;
  return <div className="grid gap-1.5 tabular-nums">
    {quota.periods.filter(item => !item.unlimited).map(item => (
      <div key={item.period} className="flex flex-wrap items-center gap-2">
        <span>{periods[item.period] ?? item.period}已用 {item.consumed}</span>
        <span className="h-1.5 min-w-12 flex-1 overflow-hidden rounded-full bg-active" aria-hidden="true">
          <span className={`block h-full rounded-full ${item.exceeded ? "bg-red" : "bg-green"}`}
            style={{ width: Math.min(100, Math.max(0, item.percent)) + "%" }} />
        </span>
        <span className={item.exceeded ? "text-red" : "text-fg"}>{item.exceeded ? "额度已用尽" : "剩余 " + (item.remaining ?? "—")}</span>
      </div>
    ))}
  </div>;
}

/** Lives inside model management. The native command owns OAuth, including the entire redirect. */
export function EvoseAccount({ count }: { count: number }) {
  const [status, setStatus] = useState<EvoseStatus>();
  const [origins, setOrigins] = useState<EvoseOrigins>({ apiOrigin: "", webOrigin: "" });
  const [channels, setChannels] = useState<EvoseChoice[]>([]);
  const [channelId, setChannelId] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<string | null>("读取账号");
  const [error, setError] = useState("");

  const apply = (next: EvoseStatus) => {
    setStatus(next);
    setOrigins({ apiOrigin: next.apiOrigin, webOrigin: next.webOrigin });
    setEditing(!next.apiOrigin || !next.webOrigin);
    setError(next.error ?? "");
    setChannels([]);
    setChannelId("");
  };
  useEffect(() => {
    let active = true;
    void daemonRpc.request<EvoseStatus>("evose.status").then(async current => {
      if (!active) return;
      apply(current);
      if (current.linked && (current.corpId || current.error)) {
        setBusy("更新额度");
        const next = await daemonRpc.request<EvoseStatus>("evose.refresh");
        if (active) apply(next);
      }
    }).catch(() => { if (active) setError("无法读取 EvoseAI 状态，请检查本机引擎是否已更新。"); })
      .finally(() => { if (active) setBusy(null); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!status?.linked || busy) return;
    let active = true;
    const off = daemonRpc.onEvent(event => {
      if (event.type !== "models.updated") return;
      void daemonRpc.request<EvoseStatus>("evose.status").then(next => {
        if (active && !next.linked) apply(next);
      }).catch(() => undefined);
    });
    return () => { active = false; off(); };
  }, [status?.linked, busy]);

  async function run(kind: "login" | "logout" | "refresh", corpId?: string) {
    if (busy) return;
    setError("");
    setBusy(kind === "login" ? "等待 Lark 授权" : kind === "logout" ? "正在退出" : "正在同步");
    try {
      const next = kind === "login"
        ? await invoke<EvoseStatus | { channels: EvoseChoice[] }>("evose_login", { options: { ...origins, channelId } })
        : await daemonRpc.request<EvoseStatus>("evose." + kind, { corpId });
      if ("channels" in next) {
        setChannels(next.channels);
        setChannelId("");
      } else apply(next);
    } catch (err) {
      setError((err instanceof Error ? err.message : String(err)).replace(/^Error: /, ""));
    } finally { setBusy(null); }
  }

  const linked = status?.linked;
  const corp = status?.organizations.find(item => item.id === status.corpId);
  const needsOrg = linked && status.organizations.length > 0 && (!corp || status.organizations.length > 1);
  const ready = origins.apiOrigin.trim() && origins.webOrigin.trim() && (!channels.length || channelId);
  return <div className="mb-2 grid gap-2 text-xs leading-relaxed text-fg-muted [&_p]:m-0" aria-busy={!!busy}>
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="m-0 text-[13px] font-semibold text-fg">EvoseAI</h3>
      {linked && <span className="text-fg-faint">{count}</span>}
      <span className="min-w-0 flex-1 truncate" title={status?.apiOrigin}>
        {linked ? [status.member, corp?.name].filter(Boolean).join(" · ") || "已登录" :
          status?.apiOrigin.replace(/^https:\/\//, "") || "企业模型与个人额度"}
      </span>
      {busy && <span className="flex items-center gap-1" role="status"><Loader2 className="animate-spin" size={13} />{busy}</span>}
      {linked ? <>
        {(corp || status.error) && <button type="button" disabled={!!busy} className="oc-button oc-button--icon size-7"
          onClick={() => void run("refresh")} title="刷新 EvoseAI 模型与额度" aria-label="刷新 EvoseAI 模型与额度"><RefreshCw size={13} /></button>}
        <button type="button" disabled={!!busy} className={action} aria-label="退出 EvoseAI"
          onClick={() => void run("logout")}><LogOut size={13} />退出</button>
      </> : <>
        <button type="button" className="oc-button oc-button--icon size-7" aria-expanded={editing}
          aria-label="EvoseAI 站点设置" title="EvoseAI 站点设置" disabled={!!busy}
          onClick={() => setEditing(!editing)}><Settings2 size={14} /></button>
        <button type="button" className={action} disabled={!!busy || !ready} onClick={() => void run("login")}>
          {status?.requiresLogin ? "使用 Lark 重新登录" : "使用 Lark 登录"}
        </button>
      </>}
    </div>
    {!linked && editing && <>
      {(["apiOrigin", "webOrigin"] as const).map(key => <label key={key} className="flex items-center gap-2">
        <span className="w-16">{key === "apiOrigin" ? "API 地址" : "网页地址"}</span>
        <input type="url" autoComplete="off" className={field} value={origins[key]} disabled={!!busy}
          placeholder={key === "apiOrigin" ? "https://api.example.com" : "https://example.com"}
          onChange={event => {
            setOrigins({ ...origins, [key]: event.target.value });
            setChannelId("");
            setChannels([]);
          }} />
      </label>)}
      <p>请核对公司的 EvoseAI 站点。网页地址只填域名和协议，授权会返回该站点的 /login。</p>
    </>}
    {!!channels.length && <select className={field} disabled={!!busy} aria-label="Lark 登录渠道" value={channelId}
      onChange={event => setChannelId(event.target.value)}>
      <option value="">请选择 Lark 登录渠道</option>
      {channels.map(channel => <option key={channel.id} value={channel.id}>{channel.name}</option>)}
    </select>}
    {needsOrg && <label className="flex items-center gap-2">计费企业
      <select className={field} disabled={!!busy} value={status.corpId ?? ""} onChange={event => void run("refresh", event.target.value)}>
        <option value="" disabled>选择企业后同步模型和额度</option>
        {status.organizations.map(org => <option key={org.id} value={org.id}>{org.name}</option>)}
      </select>
    </label>}
    {corp && <EvoseUsage quota={status?.quota} />}
    {corp && status?.quota?.summary && <p className="tabular-nums">
      本月调用 {status.quota.summary.month_calls} 次 · {status.quota.summary.month_tokens} tokens · 已用 {status.quota.summary.month_cost}
    </p>}
    {error && <p role="alert" className="text-red">{error}</p>}
    {status?.storageWarning && <p role="alert" className="text-amber">{status.storageWarning}
      <button type="button" disabled={!!busy} className={action} onClick={() => void run("refresh")}>重试</button>
    </p>}
    {!linked && !busy && <p>登录将保存在本机系统凭据存储中。选择企业模型后，请求将发往 EvoseAI 并使用你的企业额度。</p>}
  </div>;
}
