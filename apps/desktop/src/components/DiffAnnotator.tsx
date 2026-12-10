import React, { useMemo, useState } from "react";
import { Loader2, MessageSquarePlus, Send, Trash2 } from "lucide-react";
import { buildReviewFeedback, parseDiffRows, type DiffRow, type ReviewNote } from "../lib/unified-diff";

interface DiffAnnotatorProps {
  diffText: string;
  /** 提交汇总后的审阅意见（拒绝理由 / 续跑指令，由调用方决定怎么发给引擎） */
  onSubmit: (feedback: string) => void | Promise<void>;
  submitLabel: string;
  hint?: string;
  disabled?: boolean;
  busy?: boolean;
}

const ROW_TONE: Record<DiffRow["kind"], string> = {
  meta: "text-fg-faint",
  hunk: "bg-subtle text-blue",
  add: "bg-green-bg text-green",
  del: "bg-red-bg text-red",
  ctx: "text-fg-muted"
};

/**
 * 行级 diff 审阅：点任意改动行加批注，汇总成「文件:行号 + 意见」回灌给 Agent。
 * 批注挂在行 key 上，同一行重复添加会覆盖。
 */
export function DiffAnnotator({ diffText, onSubmit, submitLabel, hint, disabled, busy }: DiffAnnotatorProps) {
  const rows = useMemo(() => parseDiffRows(diffText), [diffText]);
  const [notes, setNotes] = useState<ReviewNote[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [draft, setDraft] = useState("");

  const noteByKey = useMemo(() => new Map(notes.map((note) => [note.key, note])), [notes]);

  const addNote = (row: DiffRow) => {
    const text = draft.trim();
    const { file, line } = row;
    if (!text || file === undefined || line === undefined) return;
    const side = row.side ?? "new";
    setNotes((prev) => [
      ...prev.filter((note) => note.key !== row.key),
      { key: row.key, file, line, side, code: row.text, text }
    ]);
    setActiveKey(null);
    setDraft("");
  };

  const submit = async () => {
    if (notes.length === 0 || busy) return;
    await onSubmit(buildReviewFeedback(notes));
    setNotes([]);
  };

  return (
    <div className="flex shrink-0 flex-col">
      <div className="overflow-x-auto rounded-lg border border-line font-code text-[11.5px] leading-[1.55]">
        {rows.map((row) => {
          const note = noteByKey.get(row.key);
          const annotatable = !disabled && row.line !== undefined && Boolean(row.file);
          const active = activeKey === row.key;
          return (
            <React.Fragment key={row.key}>
              <div
                className={`flex min-w-max gap-2.5 px-2.5 ${ROW_TONE[row.kind]} ${
                  annotatable ? "cursor-pointer hover:bg-hover" : ""
                } ${active ? "shadow-[inset_0_0_0_1px_var(--amber-border)]" : ""}`}
                onClick={() => {
                  if (!annotatable) return;
                  setActiveKey(row.key);
                  setDraft("");
                }}
                title={annotatable ? "点击添加批注" : undefined}
              >
                <span className="w-10 shrink-0 text-right text-fg-faint select-none">{row.line ?? ""}</span>
                <span className="whitespace-pre">{row.text || " "}</span>
              </div>
              {active && (
                <div className="flex items-center gap-2 border-y border-line bg-subtle px-2.5 py-1.5">
                  <input
                    autoFocus
                    className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-2 py-1 text-xs text-fg outline-none focus:border-amber-border"
                    value={draft}
                    placeholder={`${row.file}:${row.line} 的修改意见（回车添加，Esc 取消）`}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addNote(row);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        setActiveKey(null);
                        setDraft("");
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="flex shrink-0 items-center gap-1 rounded-full border border-line px-2.5 py-1 text-xs text-fg-muted hover:bg-hover disabled:opacity-50"
                    onClick={() => addNote(row)}
                    disabled={!draft.trim()}
                  >
                    添加
                  </button>
                </div>
              )}
              {note && (
                <div className="flex items-center gap-1.5 bg-amber-bg px-2.5 py-1.5 text-xs text-fg-muted">
                  <MessageSquarePlus size={12} className="shrink-0 text-amber" />
                  <span className="min-w-0 flex-1 break-words">{note.text}</span>
                  <button
                    type="button"
                    className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg"
                    title="删除这条批注"
                    onClick={() => setNotes((prev) => prev.filter((item) => item.key !== row.key))}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              )}
            </React.Fragment>
          );
        })}
      </div>
      <div className="flex items-center gap-2 px-2.5 pt-2">
        <span className="min-w-0 flex-1 text-[11.5px] text-fg-faint">
          {hint ?? (notes.length > 0 ? `已添加 ${notes.length} 条批注` : "点击任意改动行添加批注，回灌时按 文件:行号 定位")}
        </span>
        {notes.length > 0 && (
          <button
            type="button"
            className="flex shrink-0 items-center gap-1 rounded-full border border-line px-2.5 py-1 text-xs text-fg-muted hover:bg-hover disabled:opacity-50"
            onClick={() => setNotes([])}
            disabled={busy}
          >
            清空
          </button>
        )}
        <button
          type="button"
          className="flex shrink-0 items-center gap-1 rounded-full bg-accent px-3 py-1 text-xs text-accent-contrast hover:opacity-90 disabled:opacity-50"
          onClick={() => void submit()}
          disabled={disabled || busy || notes.length === 0}
        >
          {busy ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
          {submitLabel}
        </button>
      </div>
    </div>
  );
}
