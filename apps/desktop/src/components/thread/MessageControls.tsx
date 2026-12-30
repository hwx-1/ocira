import { useRef, useState, type ReactNode } from "react";
import { Pencil, Undo2 } from "lucide-react";
import { CopyButton } from "./Markdown";
import { MessageEditor } from "./MessageEditor";

type Completion = boolean | void;
type Action = () => Completion | Promise<Completion>;

interface Props {
  text: string;
  version: string;
  children?: ReactNode;
  hint: string;
  retryText?: string;
  saveLabel?: string;
  editTitle?: string;
  recallTitle?: string;
  onEdit?: (text: string) => ReturnType<Action>;
  onRecall?: Action;
  blocked?: string;
}

/** Capture the save closure when the user opens the editor. Never silently
 * rebase their draft onto a later render or a different conversation. */
export function MessageControls({ text, version, children, hint, onEdit, onRecall, blocked, retryText,
  saveLabel = "保存并重发", editTitle = "编辑消息", recallTitle = "撤回此消息" }: Props) {
  const [draft, setDraft] = useState<{ text: string; version: string; save: NonNullable<Props["onEdit"]> }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const run = async (action: Action) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      if (await action() !== false) setDraft(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const stale = !busy && draft && (draft.version !== version || !onEdit);
  const style = "inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-xs text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50";
  return <>
    {draft ? (
      <div className="flex w-full flex-col items-end gap-1">
        <MessageEditor value={draft.text} busy={busy} saveLabel={saveLabel}
          hint={hint} onCancel={() => { setDraft(undefined); setError(""); }}
          onChange={value => setDraft({ ...draft, text: value })}
          onSave={() => {
            if (stale || !draft.text.trim()) return;
            void run(() => draft.save(draft.text.trim()));
          }} saveDisabled={!!stale} />
        {stale && <div role="alert" className="text-xs text-red">对话已更新，原稿仍保留。请复制后重新编辑。</div>}
        {stale && <CopyButton text={draft.text} label="复制草稿" />}
      </div>
    ) : <>
      {children}
      <div data-message-actions className="flex flex-wrap items-center justify-end gap-1 text-xs">
        {text.trim() && <CopyButton text={text} className="h-7 px-1.5" label="复制" />}
        {onEdit && <button type="button" disabled={busy} title={editTitle} className={style}
          onClick={() => { setError(""); setDraft({ text: retryText ?? text, version, save: onEdit }); }}>
            <Pencil size={12} />{retryText ? "继续编辑" : "编辑"}</button>}
        {onRecall && <button type="button" disabled={busy} title={recallTitle} className={style + " hover:text-red"}
          onClick={() => void run(onRecall)}><Undo2 size={12} />撤回</button>}
        {blocked && <span className="text-[11px] text-fg-muted">{blocked}</span>}
      </div>
    </>}
    {error && <div role="alert" className="max-w-[85%] text-xs text-red">{error}</div>}
  </>;
}
