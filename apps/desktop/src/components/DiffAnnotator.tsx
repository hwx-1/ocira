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
    <div className="diff-annotator">
      <div className="diff-lines annotator-lines">
        {rows.map((row) => {
          const note = noteByKey.get(row.key);
          const annotatable = !disabled && row.line !== undefined && Boolean(row.file);
          return (
            <React.Fragment key={row.key}>
              <div
                className={`diff-line ${row.kind}${annotatable ? " annotatable" : ""}${activeKey === row.key ? " active" : ""}`}
                onClick={() => {
                  if (!annotatable) return;
                  setActiveKey(row.key);
                  setDraft("");
                }}
                title={annotatable ? "点击添加批注" : undefined}
              >
                <span className="diff-ln">{row.line ?? ""}</span>
                <span className="diff-code">{row.text || " "}</span>
              </div>
              {activeKey === row.key && (
                <div className="diff-note-editor">
                  <input
                    autoFocus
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
                  <button type="button" className="btn" onClick={() => addNote(row)} disabled={!draft.trim()}>
                    添加
                  </button>
                </div>
              )}
              {note && (
                <div className="diff-note">
                  <MessageSquarePlus size={12} />
                  <span>{note.text}</span>
                  <button
                    type="button"
                    className="icon-btn"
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
      <div className="diff-annotator-foot">
        <span className="review-hint-inline">
          {hint ?? (notes.length > 0 ? `已添加 ${notes.length} 条批注` : "点击任意改动行添加批注，回灌时按 文件:行号 定位")}
        </span>
        {notes.length > 0 && (
          <button type="button" className="btn" onClick={() => setNotes([])} disabled={busy}>
            清空
          </button>
        )}
        <button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={disabled || busy || notes.length === 0}>
          {busy ? <Loader2 size={13} className="spin" /> : <Send size={13} />}
          {submitLabel}
        </button>
      </div>
    </div>
  );
}
