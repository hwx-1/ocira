import React, { useState } from "react";
import { Dialog } from "radix-ui";
import { Check, MessageSquarePlus, Pencil, Trash2, X } from "lucide-react";
import type { GitFileChange } from "@myagent/protocol-sdk";
import type { ReviewNote } from "../../lib/unified-diff";
import { SettingsConfirmDialog } from "../settings/SettingsConfirmDialog";

export function DiscardReview({ file, busy, confirm, cancel }: {
  file: GitFileChange; busy: boolean; confirm: () => void; cancel: () => void;
}) {
  const [verified, setVerified] = useState(false);
  const created = file.untracked || file.indexStatus === "A";
  return <SettingsConfirmDialog open title="丢弃这个文件的改动？" tone="danger" busy={busy}
    description={created ? "这个新增文件会被删除，无法通过 Git 恢复。" :
      "此文件会还原到 HEAD，已暂存和未暂存的改动都会丢失。"}
    confirmLabel="丢弃改动" confirmDisabled={!verified} onCancel={cancel} onConfirm={confirm}>
    <div className="rv-discard">
      <code>{file.oldPath && file.oldPath + " → "}{file.path}</code>
      <label><input type="checkbox" checked={verified} disabled={busy} onChange={e => setVerified(e.target.checked)} />我知道此操作无法撤销</label>
    </div>
  </SettingsConfirmDialog>;
}

export function ReviewNotes({ draft, notes, save, remove, edit, close, submit, busy, disabled, error }: {
  draft: ReviewNote | null; notes: ReviewNote[]; save: (note: ReviewNote) => void; remove: (key: string) => void;
  edit: (note: ReviewNote) => void; close: () => void; submit: () => void; busy: boolean; disabled: boolean; error?: string;
}) {
  const [text, setText] = useState(draft?.text ?? "");
  const existing = draft && notes.some(n => n.key === draft.key);
  const accept = () => {
    if (draft && text.trim()) save({ ...draft, text: text.trim() });
  };
  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) close(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="oc-dialog-backdrop fixed inset-0 z-[220]" />
      <Dialog.Content className="oc-dialog-surface rv-dialog" aria-describedby={undefined}>
        <header>
          <MessageSquarePlus size={17} />
          <Dialog.Title>{draft ? existing ? "编辑行批注" : "添加行批注" : "检查批注 · " + notes.length}</Dialog.Title>
          <Dialog.Close className="rv-icon" disabled={busy} aria-label="关闭"><X size={16} /></Dialog.Close>
        </header>
        {draft ? <>
          <code>{draft.file} · {draft.side === "old" ? "旧" : "新"}版第 {draft.line} 行</code>
          <textarea autoFocus value={text} onChange={e => setText(e.target.value)} rows={4} maxLength={4000}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && (e.metaKey || e.ctrlKey)) accept();
            }} placeholder="写下希望修改的内容…" />
        </> : <div className="rv-note-list">
          {notes.map(note => <div key={note.key}>
            <div><code>{note.file} · {note.side === "old" ? "旧" : "新"}版第 {note.line} 行</code>
              <p>{note.text}</p></div>
            <button type="button" className="rv-icon" title="编辑批注" disabled={busy} onClick={() => edit(note)}><Pencil size={14} /></button>
            <button type="button" className="rv-icon" title="删除批注" disabled={busy} onClick={() => remove(note.key)}><Trash2 size={14} /></button>
          </div>)}
        </div>}
        {error && <p role="alert" className="text-red">{error}</p>}
        <footer>
          {existing && <button className="oc-button mr-auto text-red" onClick={() => { remove(draft.key); close(); }}>删除批注</button>}
          <Dialog.Close className="oc-button" disabled={busy}>取消</Dialog.Close>
          {draft ? <button className="oc-button oc-button--primary" disabled={!text.trim()} onClick={accept}>
            <Check size={14} /> 保存批注
          </button> :
            <button className="oc-button oc-button--primary" disabled={disabled || busy || !notes.length} onClick={submit}>
              {busy ? "发送中…" : "发送给 Agent"}
            </button>}
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
