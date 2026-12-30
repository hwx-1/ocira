import React, { useEffect, useId, useState } from "react";
import { AlertTriangle, Loader2, ShieldAlert, Trash2 } from "lucide-react";
import { useDialogFocus } from "../../lib/dialog-focus";
import { ChoiceCheck } from "../Controls";

export interface SecondaryConfirmConfig {
  tone: "warn" | "danger";
  title: string;
  description: string;
  details: string[];
  acknowledgementLabel?: string;
  confirmLabel: string;
  irreversibleNote?: string;
}

interface GitSecondaryConfirmModalProps {
  open: boolean;
  config: SecondaryConfirmConfig | null;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * 受保护分支 / 外部工具工作树 / 丢弃改动强确认弹窗。
 * 接入 useDialogFocus：破坏性或受保护确认默认聚焦「取消」，支持 Tab 循环，Esc 关闭并归还焦点。
 */
export function GitSecondaryConfirmModal({
  open,
  config,
  busy = false,
  onCancel,
  onConfirm
}: GitSecondaryConfirmModalProps) {
  const titleId = useId();
  const descId = useId();
  const [acknowledged, setAcknowledged] = useState(false);

  useEffect(() => {
    if (open) setAcknowledged(false);
  }, [open, config?.title]);

  const panelRef = useDialogFocus({
    enabled: open && Boolean(config),
    onClose: () => {
      if (!busy) onCancel();
    },
    initialFocus: "[data-secondary-cancel]"
  });

  if (!open || !config) return null;

  const needsAck = Boolean(config.acknowledgementLabel);
  const canSubmit = !busy && (!needsAck || acknowledged);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="oc-dialog-surface w-full max-w-[440px] p-4 text-xs text-fg shadow-xl"
      >
        <div className="flex items-start gap-2.5">
          {config.tone === "danger" ? (
            <Trash2 size={16} className="mt-0.5 shrink-0 text-red" aria-hidden />
          ) : (
            <ShieldAlert size={16} className="mt-0.5 shrink-0 text-amber" aria-hidden />
          )}
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="m-0 text-sm font-semibold text-fg">
              {config.title}
            </h2>
            <p id={descId} className="mt-1.5 leading-5 text-fg-muted">
              {config.description}
            </p>
          </div>
        </div>

        {config.details.length > 0 && (
          <ul className="mt-3 max-h-40 list-disc space-y-1 overflow-y-auto rounded-lg border border-line bg-subtle/60 py-2 pl-6 pr-3 text-[11.5px] leading-5 text-fg-muted">
            {config.details.map((line, index) => (
              <li key={index} className="break-words font-code">
                {line}
              </li>
            ))}
          </ul>
        )}

        {config.irreversibleNote && (
          <div className="mt-3 flex items-start gap-1.5 rounded-lg border border-red/30 bg-red-bg px-2.5 py-2 text-[11.5px] text-red">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
            <span>{config.irreversibleNote}</span>
          </div>
        )}

        {config.acknowledgementLabel && (
          <label className="mt-3 flex cursor-pointer items-start gap-2 rounded-lg border border-line px-2.5 py-2 text-[11.5px] leading-5 text-fg">
            <ChoiceCheck checked={acknowledged} disabled={busy} onChange={setAcknowledged} />
            <span>{config.acknowledgementLabel}</span>
          </label>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            data-secondary-cancel
            className="oc-button oc-button--compact min-h-[30px] px-3 text-xs"
            disabled={busy}
            onClick={onCancel}
          >
            取消（不执行任何变更）
          </button>
          <button
            type="button"
            className={`oc-button oc-button--compact min-h-[30px] gap-1.5 px-3 text-xs ${
              config.tone === "danger" ? "oc-button--danger" : "oc-button--primary"
            }`}
            disabled={!canSubmit}
            onClick={onConfirm}
          >
            {busy && <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden />}
            {config.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
