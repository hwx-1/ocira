import React, { useEffect, useId, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { daemonRpc } from "../lib/daemon-rpc";
import { useDialogFocus } from "../lib/dialog-focus";
import { useI18n } from "../lib/i18n";

interface Review {
  computer: boolean;
  approvalId: string;
  label: string;
  summary: string;
  detail: string;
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
      await daemonRpc.request(item.computer ? "computer.resolve" : "bot.mcp.resolve", { approvalId: item.approvalId, approved });
      clear();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  const ref = useDialogFocus({ onClose: () => void decide(false), initialFocus: "[data-safe-cancel]" });
  return <div className="oc-dialog-backdrop fixed inset-0 z-[110] flex items-center justify-center p-4">
    <div className="oc-dialog-surface flex max-h-[85vh] w-[480px] max-w-full select-text flex-col gap-4 overflow-auto p-5"
      ref={ref} role="dialog" aria-modal="true" aria-labelledby={title}>
      <h2 id={title} className="m-0 flex items-center gap-2 text-[15px] font-semibold">
        <ShieldAlert size={18} className="shrink-0 text-amber" />
        {item.computer ? (en ? "Review computer action" : "确认电脑操作") : en ? "Review MCP request" : "确认 MCP 请求"}
      </h2>
      <div className="break-all text-[13px]">
        <div className="mb-1 text-fg-muted">{item.label}</div>
        {item.summary}
      </div>
      <pre className="m-0 max-h-[40vh] shrink-0 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-subtle p-3 font-code text-xs">{item.detail}</pre>
      <p className="m-0 text-xs leading-relaxed text-fg-muted">{item.computer
        ? (en ? "Allow once. Ocira can refocus the approved app. Window screenshots are sent to a vision model."
          : "只允许本次操作。Ocira 可切回已批准的应用。截屏时会将当前窗口发送给视觉模型。")
        : en ? "Allow once only. The service can run code or send data outside Ocira. Its results may appear in this conversation."
        : "只授权本次请求。服务可能运行程序或向外部发送数据，返回内容可能出现在本次对话中。"}</p>
      {failed && <div role="alert" className="text-xs text-red">{en ? "Could not submit. Please retry." : "提交失败，请重试。"}</div>}
      <div className="flex justify-end gap-2">
        <button data-safe-cancel className="oc-button oc-button--subtle" disabled={busy} onClick={() => void decide(false)}>{en ? "Deny" : "拒绝"}</button>
        <button className="oc-button oc-button--primary" disabled={busy} onClick={() => void decide(true)}>{en ? "Allow once" : "允许一次"}</button>
      </div>
    </div>
  </div>;
}

/** Parallel group members can each ask for a different approval. */
export function McpReview() {
  const [queue, setQueue] = useState<Review[]>([]);
  const [status, setStatus] = useState("");
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const off = daemonRpc.onEvent(e => {
      if ((e.type === "mcp.review" || e.type === "computer.review") && typeof e.approvalId === "string") {
        const item = { computer: e.type === "computer.review", approvalId: e.approvalId, label: String(e.label), summary: String(e.summary), detail: String(e.detail) };
        setQueue(items => items.some(row => row.approvalId === item.approvalId) ? items : [...items, item]);
      } else if (e.type === "mcp.review.closed" || e.type === "computer.review.closed") {
        setQueue(items => items.filter(row => row.approvalId !== e.approvalId));
      } else if (e.type === "mcp.progress" || e.type === "computer.progress") {
        clearTimeout(timer);
        const marker = e.phase === "started" ? "…" : e.phase === "completed" ? "✓" : "×";
        setStatus([e.label, e.serverName, e.toolName, marker].filter(Boolean).join(" · "));
        timer = setTimeout(() => setStatus(""), e.phase === "started" ? 60_000 : 3000);
      }
    });
    const unsubscribe = daemonRpc.onState(state => {
      if (state !== "open") { setQueue([]); setStatus(""); }
    });
    return () => { off(); unsubscribe(); clearTimeout(timer); };
  }, []);
  const current = queue[0];
  if (!current) return status ? <div className="pointer-events-none fixed bottom-6 left-1/2 z-50 max-w-lg -translate-x-1/2 truncate rounded-lg bg-surface px-4 py-2 text-xs shadow-md" role="status">{status}</div> : null;
  return <Request key={current.approvalId} item={current} clear={() =>
    setQueue(items => items.filter(row => row.approvalId !== current.approvalId))} />;
}
