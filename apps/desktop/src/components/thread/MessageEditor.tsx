import React, { useEffect, useRef } from "react";
import { Loader2 } from "lucide-react";

/** 对话消息编辑：单行气泡承载正文，随内容自动长高；操作与提示收在同一条底栏。 */
export function MessageEditor({
  value,
  onChange,
  onCancel,
  onSave,
  busy = false,
  saveDisabled = false,
  saveLabel = "保存",
  hint
}: {
  value: string;
  onChange: (value: string) => void;
  onCancel: () => void;
  onSave: () => void;
  busy?: boolean;
  saveDisabled?: boolean;
  saveLabel?: string;
  hint?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [value]);

  return (
    <div className="oc-field w-full max-w-[85%] rounded-[16px] px-3 py-2">
      <textarea
        ref={ref}
        rows={1}
        autoFocus
        aria-label="编辑消息"
        className="oc-field-inner max-h-[180px] w-full resize-none text-[13.5px] leading-[1.65] text-fg disabled:opacity-60"
        value={value}
        disabled={busy}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            if (value.trim() && !busy && !saveDisabled) onSave();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
        }}
      />
      <div className="mt-1 flex min-w-0 items-center gap-2">
        {hint && <span className="min-w-0 flex-1 text-[11px] text-fg-faint">{hint}</span>}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-full px-2 py-1 text-[11.5px] text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy || saveDisabled || !value.trim()}
            onClick={onSave}
            className="inline-flex h-6 items-center gap-1 rounded-full bg-accent px-2.5 text-[11.5px] font-medium text-accent-contrast transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {busy && <Loader2 size={10} className="animate-spin" />}
            {saveLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
