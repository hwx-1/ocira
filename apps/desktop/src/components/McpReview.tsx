import React, { useEffect, useId, useState } from "react";
import { ExternalLink, Loader2, ShieldAlert, X } from "lucide-react";
import { openExternal } from "../lib/cloud-client";
import { daemonRpc } from "../lib/daemon-rpc";
import { computerFailureHint } from "../lib/computer-preview";
import { useDialogFocus } from "../lib/dialog-focus";
import { useI18n } from "../lib/i18n";
import { McpBrandIcon } from "./McpIcon";
import { openSettings } from "./settings/settings-open-event";

interface Review {
  kind: "mcp" | "computer" | "grant" | "settings";
  approvalId: string;
  label: string;
  summary: string;
  detail: string;
  service?: string;
}

function Request({ item, clear }: { item: Review; clear: () => void }) {
  const { lang } = useI18n();
  const en = lang === "en";
  const title = useId();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const decide = async (approved: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      if (item.kind === "settings") { clear(); return; }
      await daemonRpc.request(item.kind === "computer" ? "computer.resolve" : "bot.mcp.resolve", { approvalId: item.approvalId, approved });
      clear();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  const ref = useDialogFocus({ onClose: () => void decide(false), initialFocus: "[data-safe-cancel]" });
  const heading = item.kind === "computer" ? (en ? "Review computer action" : "确认电脑操作")
    : item.kind === "grant" ? (en ? "Grant MCP access" : "授权 MCP 访问")
    : item.kind === "settings" ? (en ? "Permission required" : "需要授予权限")
    : en ? "Review MCP request" : "确认 MCP 请求";
  const note = item.kind === "computer"
    ? (en ? "Allow once. Ocira can refocus the approved app. Window screenshots are sent to a vision model."
      : "只允许本次操作。Ocira 可切回已批准的应用。截屏时会将当前窗口发送给视觉模型。")
    : item.kind === "grant"
    ? (en ? "Allow adding and connecting the service below right away. Individual tool calls still ask for review."
      : "允许立即自动配置并连接下面的服务（首次远程授权将在浏览器完成登录）。之后的工具调用仍会逐次确认。")
    : item.kind === "settings"
    ? (en ? "Only you can change this in Settings. The Bot cannot grant it itself."
      : "该限制只能由你在设置中调整，Bot 无法自行授予。")
    : en ? "Allow once only. The service can run code or send data outside Ocira. Its results may appear in this conversation."
    : "只授权本次请求。服务可能运行程序或向外部发送数据，返回内容可能出现在本次对话中。";
  return <div className="oc-dialog-backdrop fixed inset-0 z-[240] flex items-center justify-center p-4">
    <div className="oc-dialog-surface flex max-h-[85vh] w-[480px] max-w-full select-text flex-col gap-4 overflow-auto p-5"
      ref={ref} role="dialog" aria-modal="true" aria-labelledby={title}>
      <h2 id={title} className="m-0 flex items-center gap-2 text-[15px] font-semibold">
        <ShieldAlert size={18} className="shrink-0 text-amber" />
        {heading}
      </h2>
      <div className="flex items-start gap-3 break-all text-[13px]">
        {(item.kind === "mcp" || item.kind === "grant") && (
          <McpBrandIcon id={item.service} name={item.service || item.summary} url={item.detail} size={36} />
        )}
        <div className="min-w-0 flex-1">
          <div className="mb-1 text-fg-muted">{item.label}</div>
          {item.summary}
        </div>
      </div>
      <pre className="m-0 max-h-[40vh] shrink-0 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-subtle p-3 font-code text-xs">{item.detail}</pre>
      <p className="m-0 text-xs leading-relaxed text-fg-muted">{note}</p>
      {failed && <div role="alert" className="text-xs text-red">{en ? "Could not submit. Please retry." : "提交失败，请重试。"}</div>}
      <div className="flex justify-end gap-2">
        <button data-safe-cancel className="oc-button oc-button--subtle" disabled={busy} onClick={() => void decide(false)}>
          {item.kind === "settings" ? (en ? "Close" : "关闭") : en ? "Deny" : "拒绝"}
        </button>
        {item.kind === "settings"
          ? <button className="oc-button oc-button--primary" disabled={busy}
              onClick={() => { clear(); openSettings("configuration"); }}>{en ? "Open settings" : "打开设置"}</button>
          : <button className="oc-button oc-button--primary" disabled={busy} onClick={() => void decide(true)}>
              {item.kind === "grant" ? (en ? "Grant and continue" : "授权并继续") : en ? "Allow once" : "允许一次"}
            </button>}
      </div>
    </div>
  </div>;
}

/** Parallel group members can each ask for a different approval. */
export function McpReview() {
  const { lang } = useI18n();
  const en = lang === "en";
  const [queue, setQueue] = useState<Review[]>([]);
  const [status, setStatus] = useState("");
  const [oauthWait, setOauthWait] = useState<{ serverName: string; url: string; endpoint: string } | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const off = daemonRpc.onEvent(e => {
      if (e.type === "mcp.oauth.open" && typeof e.url === "string" && e.url) {
        const next = {
          serverName: String(e.serverName || "MCP"),
          url: e.url,
          endpoint: String(e.endpoint || "")
        };
        setOauthWait(next);
        void openExternal(next.url).catch(() => undefined);
      } else if (e.type === "mcp.oauth.closed") {
        setOauthWait(prev => (!prev || !e.endpoint || prev.endpoint === e.endpoint ? null : prev));
      } else if (["mcp.review", "computer.review", "mcp.grant", "mcp.settings"].includes(String(e.type)) && typeof e.approvalId === "string") {
        const kind = e.type === "computer.review" ? "computer" : e.type === "mcp.grant" ? "grant" : e.type === "mcp.settings" ? "settings" : "mcp";
        const item: Review = {
          kind,
          approvalId: e.approvalId,
          label: String(e.label),
          summary: String(e.summary),
          detail: String(e.detail),
          service: typeof e.service === "string" ? e.service : undefined
        };
        setQueue(items => items.some(row => row.approvalId === item.approvalId) ? items : [...items, item]);
      } else if (["mcp.review.closed", "computer.review.closed", "mcp.grant.closed"].includes(String(e.type))) {
        setQueue(items => items.filter(row => row.approvalId !== e.approvalId));
      } else if (e.type === "mcp.progress" || e.type === "computer.progress") {
        clearTimeout(timer);
        const marker = e.phase === "started" ? "…" : e.phase === "completed" ? "✓" : "×";
        const hint = e.type === "computer.progress" && e.phase === "failed" ? computerFailureHint(e.failureCode) : undefined;
        setStatus([e.label, e.serverName, e.toolName, marker, hint].filter(Boolean).join(" · "));
        timer = setTimeout(() => setStatus(""), e.phase === "started" ? 60_000 : hint ? 8000 : 3000);
      }
    });
    const unsubscribe = daemonRpc.onState(state => {
      if (state !== "open") { setQueue([]); setStatus(""); setOauthWait(null); }
    });
    return () => { off(); unsubscribe(); clearTimeout(timer); };
  }, []);
  const current = queue[0];
  return <>
    {current && <Request key={current.approvalId} item={current} clear={() =>
      setQueue(items => items.filter(row => row.approvalId !== current.approvalId))} />}
    {oauthWait && (
      <div
        role="status"
        className="oc-dialog-surface fixed bottom-6 left-1/2 z-[245] flex w-[min(480px,92vw)] -translate-x-1/2 items-center gap-3 px-4 py-3 text-xs"
      >
        <McpBrandIcon name={oauthWait.serverName} url={oauthWait.endpoint} size={32} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 font-medium text-fg">
            <Loader2 size={12} className="shrink-0 animate-spin" />
            <span className="truncate">
              {en ? `Waiting for ${oauthWait.serverName} sign-in in browser…` : `正在等待 ${oauthWait.serverName} 浏览器授权登录…`}
            </span>
          </div>
          <div className="mt-0.5 text-[11px] text-fg-muted">
            {en ? "Complete authorization in your browser to return automatically." : "在弹出的浏览器页面确认授权后将自动返回 Ocira。"}
          </div>
        </div>
        <button
          type="button"
          className="oc-button oc-button--subtle oc-button--compact shrink-0"
          onClick={() => void openExternal(oauthWait.url)}
        >
          <ExternalLink size={12} />
          {en ? "Re-open" : "重新打开"}
        </button>
        <button
          type="button"
          className="oc-button oc-button--icon"
          aria-label={en ? "Dismiss" : "关闭提示"}
          onClick={() => setOauthWait(null)}
        >
          <X size={14} />
        </button>
      </div>
    )}
    {!current && !oauthWait && status && (
      <div className="pointer-events-none fixed bottom-6 left-1/2 z-50 max-w-lg -translate-x-1/2 break-words rounded-lg bg-surface px-4 py-2 text-xs shadow-md" role="status">
        {status}
      </div>
    )}
  </>;
}
