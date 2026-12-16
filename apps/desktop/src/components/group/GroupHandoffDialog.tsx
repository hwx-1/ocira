import React, { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronDown, FileText, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import {
  HANDOFF_ENTRY_LIMIT, HANDOFF_SHEET_LIMIT, HANDOFF_TEXT_LIMIT,
  type GroupHandoffEntry, type GroupHandoffSource, type GroupHandoffView
} from "@myagent/protocol-sdk";
import type { BotInfo, GroupMessageView } from "../../lib/workspace-types";
import { daemonRpc } from "../../lib/daemon-rpc";
import { useDialogFocus } from "../../lib/dialog-focus";

const labels = { decision: "决策", contract: "接口约定", handoff: "交接", question: "待确认" };
const icon = "oc-button oc-button--icon oc-button--compact shrink-0";
const button = "oc-button oc-button--compact px-2 py-1 text-xs";
const primary = button + " oc-button--primary";
const blank = () => ({ kind: "decision", text: "", sourceMessageId: null } as Draft);
type Draft = Pick<GroupHandoffEntry, "kind" | "text" | "sourceMessageId"> & { id?: string };

export function GroupHandoffDialog({ groupId, messages, bots, initial, onClose }: {
  groupId: string; messages: GroupMessageView[]; bots: Map<string, BotInfo>;
  initial?: GroupMessageView; onClose: () => void;
}) {
  const titleId = useId();
  const [sheet, setSheet] = useState<GroupHandoffView>();
  const [draft, setDraft] = useState<Draft | null>(() => initial ? {
    ...blank(), sourceMessageId: initial.id, text: initial.content.length <= HANDOFF_TEXT_LIMIT ? initial.content : ""
  } : null);
  const [removing, setRemoving] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  const seq = useRef(0);
  const close = () => { if (!busy) onClose(); };
  const ref = useDialogFocus({ onClose: close });
  const textarea = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (draft) textarea.current?.focus(); }, [Boolean(draft), draft?.id, Boolean(sheet)]);
  const load = async (refresh: boolean) => {
    const request = ++seq.current;
    setError(""); setBusy(true);
    try {
      const data = await daemonRpc.request<GroupHandoffView>("group.handoff.read", { groupId });
      if (seq.current !== request || data.groupId !== groupId) return;
      setSheet(data); setRemoving(undefined); setRefreshed(refresh && Boolean(draft));
    } catch (e) {
      if (seq.current === request) setError(e instanceof Error ? e.message : "读取失败，请重试");
    } finally {
      if (seq.current === request) setBusy(false);
    }
  };
  useEffect(() => { void load(false); return () => { ++seq.current; }; }, [groupId]);
  const submit = async (removeId?: string) => {
    if (!sheet || busy || (!removeId && !draft)) return;
    const payload = removeId ? { action: "remove", id: removeId } : {
      action: "save", id: draft?.id, entry: { kind: draft!.kind, text: draft!.text.trim(), sourceMessageId: draft!.sourceMessageId }
    };
    setBusy(true); setError("");
    try {
      const data = await daemonRpc.request<GroupHandoffView>("group.handoff.edit", {
        ...payload, groupId, revision: sheet.revision, confirmed: true
      });
      if (data.groupId !== groupId) return;
      setSheet(data); setRemoving(undefined); setDraft(null); setRefreshed(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败，请重试");
    } finally { setBusy(false); }
  };
  const begin = (next: Draft | null) => {
    setDraft(next); setRemoving(undefined); setRefreshed(false); setError("");
  };
  const recent = messages.filter(m => m.groupId === groupId && m.sender !== "system" &&
    !m.meta?.incomplete && (m.kind === "text" || m.kind === "result")).reverse();
  const preview = (id: number) => {
    const saved = [...(sheet?.sources ?? []), ...(sheet?.receipts ?? [])].find(r => r.messageId === id);
    const msg = recent.find(m => m.id === id);
    return saved?.text || msg?.meta?.result || msg?.content || "来源已不可用";
  };
  const from = (s: GroupHandoffSource) => bots.get(s.botId ?? "")?.name ?? (s.botId ? "Bot" : "我");
  const prior = sheet?.entries.find(e => e.id === draft?.id);
  const characters = (sheet?.entries ?? []).reduce((sum, entry) => sum + entry.text.length, 0);
  const over = draft && characters - (prior?.text.length ?? 0) + draft.text.trim().length > HANDOFF_SHEET_LIMIT;
  return (
    <div className="oc-dialog-backdrop fixed inset-0 z-[115] flex items-center justify-center p-4" onClick={close}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={e => e.stopPropagation()}
        className="oc-dialog-surface flex max-h-[min(720px,calc(100vh-48px))] w-full max-w-[570px] flex-col overflow-hidden rounded-2xl text-[13px] text-fg">
        <header className="flex items-center gap-2 px-5 pt-4">
          <FileText size={16} aria-hidden />
          <h3 id={titleId} className="font-semibold">群交接</h3>
          {sheet && <span className="text-xs text-fg-muted">v{sheet.revision} · {characters}/{HANDOFF_SHEET_LIMIT}</span>}
          <div className="flex-1" />
          <button type="button" className={icon} aria-label="刷新交接" title="刷新交接" disabled={busy} onClick={() => void load(true)}><RefreshCw size={14} /></button>
          <button type="button" className={icon} aria-label="关闭群交接" onClick={close}><X size={15} /></button>
        </header>
        <p className="px-5 py-2 text-xs leading-5 text-fg-muted">经你确认的内容会共享给本群后续讨论和任务，不含私聊，也不会授予操作权限。</p>
        <div className="min-h-0 overflow-y-auto px-5 pb-5">
          {error && <div role="alert" className="mb-2 break-words text-xs text-red">{error} <button type="button" className={button} disabled={busy} onClick={() => void load(true)}>刷新</button></div>}
          {busy && !sheet && <div role="status" className="py-4 text-fg-muted">正在读取交接…</div>}
          {sheet && (draft ? (
            <form className="space-y-3" onSubmit={e => { e.preventDefault(); void submit(); }}>
              <div className="flex flex-wrap gap-1" role="group" aria-label="交接类型">
                {(Object.keys(labels) as Draft["kind"][]).map(kind => <button key={kind} type="button"
                  className={button + (kind === draft.kind ? " bg-active font-medium text-accent" : "")}
                  disabled={busy} aria-pressed={draft.kind === kind} onClick={() => setDraft({ ...draft, kind })}>{labels[kind]}</button>)}
              </div>
              {refreshed && <div role="status" className="break-words text-xs text-amber">已保留草稿，请核对最新版本。{draft.id && (prior ? "当前记录：" + prior.text : "此条已移除，请取消后新增。")}</div>}
              {draft.sourceMessageId && <details open className="text-xs text-fg-muted">
                <summary className="cursor-pointer">来源 · 公开消息 #{draft.sourceMessageId}</summary>
                <div className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-subtle p-2">{preview(draft.sourceMessageId)}</div>
              </details>}
              {!draft.sourceMessageId && recent.length > 0 && <details className="text-xs text-fg-muted">
                <summary className="cursor-pointer">引用群内公开消息（可选）</summary>
                <div className="mt-1 max-h-36 overflow-auto">{recent.map(m => <button key={m.id} type="button" disabled={busy}
                  className="block w-full truncate rounded-md p-1.5 text-left hover:bg-hover" onClick={() => setDraft({ ...draft, sourceMessageId: m.id })}>#{m.id} · {preview(m.id).slice(0, 100)}</button>)}</div>
              </details>}
              {draft.sourceMessageId && <button type="button" className={button} disabled={busy} onClick={() => setDraft({ ...draft, sourceMessageId: null })}>取消引用</button>}
              <textarea ref={textarea} rows={4} className="oc-field w-full resize-y rounded-xl p-3 text-[13px]" aria-label="交接内容"
                placeholder="写清约定、负责人、产出或待确认事项…" disabled={busy} maxLength={HANDOFF_TEXT_LIMIT} value={draft.text}
                onChange={e => setDraft({ ...draft, text: e.target.value })} />
              <div className="flex flex-wrap items-center gap-2">
                <span className="mr-auto text-xs text-fg-muted">{draft.text.length}/{HANDOFF_TEXT_LIMIT}{over ? " · 总长度超限，请精简" : ""}</span>
                <button className={button} type="button" disabled={busy} onClick={() => begin(null)}>取消</button>
                <button className={primary} type="submit" disabled={busy || !draft.text.trim() || Boolean(over) || Boolean(draft.id && !prior)}>
                  <Check size={12} aria-hidden /> 确认并共享</button>
              </div>
            </form>
          ) : <>
            <div className="flex items-center justify-between py-2">
              <span className="text-xs font-medium text-fg-muted">已确认记录 · {sheet.entries.length}/{HANDOFF_ENTRY_LIMIT}</span>
              <button type="button" className={button} disabled={busy || sheet.entries.length >= HANDOFF_ENTRY_LIMIT} onClick={() => begin(blank())}>
                <Plus size={14} /> 新增记录</button>
            </div>
            {!sheet.entries.length && <p className="py-5 text-center text-xs text-fg-muted">还没有确认的记录。可从群消息或任务回执中提炼。</p>}
            {sheet.entries.map(entry => <div key={entry.id} className="group flex min-w-0 items-start gap-2 py-2">
              <span className="mt-1 shrink-0 text-[11px] font-medium text-accent">{labels[entry.kind]}</span>
              <div className="min-w-0 flex-1 whitespace-pre-wrap break-words leading-6">{entry.text}
                {entry.sourceMessageId && <details className="text-xs text-fg-muted"><summary className="cursor-pointer">来源 #{entry.sourceMessageId}</summary>
                  <p className="max-h-32 overflow-auto whitespace-pre-wrap break-words py-1">{preview(entry.sourceMessageId)}</p></details>}
                {removing === entry.id && <div className="mt-2 flex flex-wrap gap-1 text-xs">
                  <button type="button" className={button} disabled={busy} onClick={() => setRemoving(undefined)}>取消</button>
                  <button type="button" className={button + " text-red"} disabled={busy} onClick={() => void submit(entry.id)}>确认移除</button>
                </div>}
              </div>
              <button className={icon} type="button" aria-label="编辑记录" disabled={busy} onClick={() => begin({ ...entry })}><Pencil size={13} /></button>
              <button className={icon} type="button" aria-label="移除记录" disabled={busy} onClick={() => setRemoving(entry.id)}><Trash2 size={13} /></button>
            </div>)}
            {sheet.receipts.length > 0 && <section className="mt-3 space-y-2">
              <h4 className="text-xs text-fg-muted">最近任务回执 · 未确认为决策</h4>
              {sheet.receipts.map(r => <details key={r.messageId} className="text-xs">
                <summary className="flex cursor-pointer items-center gap-1 truncate py-1"><ChevronDown size={13} />{from(r)} · {r.status === "completed" ? "完成" : "未完成"} · {r.taskId}</summary>
                <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words py-2 font-sans leading-5">{r.text}</pre>
                <button type="button" className={button} disabled={busy || sheet.entries.length >= HANDOFF_ENTRY_LIMIT}
                  onClick={() => begin({ kind: "handoff", text: r.text.length <= HANDOFF_TEXT_LIMIT ? r.text : "", sourceMessageId: r.messageId })}>提炼为交接</button>
              </details>)}
            </section>}
          </>)}
        </div>
      </div>
    </div>
  );
}
