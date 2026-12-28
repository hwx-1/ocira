import React, { useState } from "react";
import { Check, CheckCircle2, ShieldAlert, XCircle } from "lucide-react";
import type { DecisionGateOption, DecisionGateStatus, DecisionGateView } from "../../lib/workspace-types";

export interface GroupGateCardProps {
  gateId: string;
  handoff?: boolean;
  requestText?: string;
  question: string;
  options: DecisionGateOption[];
  /** 来自持久化 gate 列表的最新权威状态（若已决断则优先生效） */
  liveGate?: DecisionGateView;
  fallbackStatus?: DecisionGateStatus;
  fallbackSelected?: string | null;
  fallbackNote?: string | null;
  authorName?: string;
  disabled?: boolean;
  onResolve: (input: {
    gateId: string;
    status: "resolved" | "rejected";
    selectedOption?: string;
    note?: string;
  }) => Promise<void>;
}

/**
 * 群聊决策门交互卡片（对标 Orca orchestration gate-create / gate-resolve）：
 * - pending：展示明确选项按钮与补充说明输入框，群主点击即决断并自动唤醒对应 Bot 继续推进；
 * - resolved / rejected / cancelled：自动收敛为紧凑单行回执，不占屏。
 */
export function GroupGateCard({
  gateId,
  handoff = false,
  requestText,
  question,
  options,
  liveGate,
  fallbackStatus = "pending",
  fallbackSelected,
  fallbackNote,
  authorName,
  disabled,
  onResolve
}: GroupGateCardProps) {
  const status: DecisionGateStatus = liveGate?.status ?? fallbackStatus;
  const effectiveOptions = liveGate?.options?.length ? liveGate.options : options;
  const selectedFinal = liveGate?.selectedOption ?? fallbackSelected ?? null;
  const noteFinal = liveGate?.note ?? fallbackNote ?? null;

  const [selectedKey, setSelectedKey] = useState<string>(effectiveOptions[0]?.key ?? "");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (nextStatus: "resolved" | "rejected") => {
    if (busy || disabled) return;
    setBusy(true);
    setError(null);
    try {
      await onResolve({
        gateId,
        status: nextStatus,
        selectedOption: nextStatus === "resolved" ? (selectedKey || undefined) : undefined,
        note: note.trim() || undefined
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (status !== "pending") {
    const chosen = selectedFinal ? effectiveOptions.find((o) => o.key === selectedFinal) : undefined;
    const isRejected = status === "rejected" || status === "cancelled";
    return (
      <div className="my-1 flex w-full items-center gap-2 rounded-xl border border-line/60 bg-subtle/40 px-3 py-2 text-[12px] text-fg-muted">
        {isRejected ? (
          <XCircle size={13} className="shrink-0 text-red" />
        ) : (
          <CheckCircle2 size={13} className="shrink-0 text-green" />
        )}
        <span className="font-medium text-fg">{handoff ? (isRejected ? "已取消转交" : "文件转交已启动") :
          (isRejected ? "决策门已驳回" : "决策门已拍板")}</span>
        <span className="min-w-0 flex-1 truncate">{question}</span>
        {chosen && !handoff && (
          <span className="shrink-0 rounded-full bg-active px-2 py-0.5 text-[11px] font-medium text-fg">
            {chosen.key}. {chosen.label}
          </span>
        )}
        {!chosen && selectedFinal && (
          <span className="shrink-0 rounded-full bg-active px-2 py-0.5 text-[11px] font-medium text-fg">
            {selectedFinal}
          </span>
        )}
        {noteFinal && <span className="max-w-[200px] truncate text-[11px] text-fg-faint">{noteFinal}</span>}
      </div>
    );
  }

  return (
    <section
      id={"group-gate-" + gateId} tabIndex={-1}
      aria-label={`决策门：${question}`}
      className="gc-gate my-1.5 w-full rounded-2xl border border-line bg-surface p-4 shadow-2xs"
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-amber-bg text-amber">
          <ShieldAlert size={12} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-fg-faint">
            <span className="font-semibold text-amber">{handoff ? "文件转交 · 等待桌面确认" : "决策门 · 等待拍板"}</span>
            {authorName && <span>发起方：{authorName}</span>}
          </div>
          <p className="m-0 mt-1 whitespace-pre-wrap break-words text-[13px] font-medium leading-[1.55] text-fg">{question}</p>
          {handoff && requestText && (
            <details className="mt-2 text-xs text-fg-muted">
              <summary className="cursor-pointer">查看成员提交的工作要求</summary>
              <p className="my-2 max-h-48 overflow-auto whitespace-pre-wrap break-words" dir="auto">{requestText}</p>
            </details>
          )}
        </div>
      </div>

      {!handoff && effectiveOptions.length > 0 && (
        <div className="gc-options mt-3 grid gap-2">
          {effectiveOptions.map((opt) => {
            const active = selectedKey === opt.key;
            return (
              <button
                key={opt.key}
                aria-pressed={active}
                type="button"
                disabled={busy || disabled}
                onClick={() => setSelectedKey(opt.key)}
                className={`flex w-full items-start gap-2 rounded-xl border px-3 py-2 text-left transition-colors ${
                  active
                    ? "border-fg/40 bg-active/70 text-fg"
                    : "border-line/65 bg-subtle/30 text-fg-muted hover:border-line-strong hover:bg-hover/60 hover:text-fg"
                }`}
              >
                <span
                  className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold ${
                    active ? "bg-accent text-accent-contrast" : "bg-active text-fg-muted"
                  }`}
                >
                  {opt.key}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[12.5px] font-medium text-fg">{opt.label}</span>
                  {opt.description && (
                    <span className="mt-0.5 block text-[11.5px] leading-[1.5] text-fg-faint">{opt.description}</span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {!handoff && <input
          type="text"
          className="oc-field min-w-[160px] flex-1 rounded-lg px-2.5 py-1.5 text-[12px] text-fg"
          placeholder="可选：补充拍板说明或约束条件…"
          value={note}
          disabled={busy || disabled}
          onChange={(e) => setNote(e.target.value)}
        />}
        <button
          type="button"
          className="oc-button oc-button--compact oc-button--subtle px-2.5 py-1.5 text-[11.5px] text-red hover:bg-red-bg/50"
          disabled={busy || disabled}
          onClick={() => void submit("rejected")}
        >
          {handoff ? "取消转交" : "驳回调整"}
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1.5 text-[11.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
          disabled={busy || disabled || (handoff && selectedKey !== "start")}
          onClick={() => void submit("resolved")}
        >
          <Check size={12} />
          <span>{handoff ? "按以上范围启动" : selectedKey ? `确认方案 ${selectedKey} 并唤醒继续` : "确认并唤醒继续"}</span>
        </button>
      </div>
      {error && <p className="m-0 mt-1.5 text-[11.5px] text-red">{error}</p>}
    </section>
  );
}
