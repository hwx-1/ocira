import React, { useId } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Loader2, ShieldAlert, X } from "lucide-react";
import { useDialogFocus } from "../../lib/dialog-focus";
import { useI18n } from "../../lib/i18n";

export interface SettingsConfirmDialogProps {
  open: boolean;
  title: string;
  description?: React.ReactNode;
  children?: React.ReactNode;
  tone?: "danger" | "warn" | "primary";
  confirmLabel: string;
  cancelLabel?: string;
  confirmDisabled?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/** 设置页统一确认弹窗：所有需要用户明确同意才能开启或执行的高风险操作均通过此弹窗确认。 */
export function SettingsConfirmDialog({
  open,
  title,
  description,
  children,
  tone = "warn",
  confirmLabel,
  cancelLabel,
  confirmDisabled,
  busy,
  onCancel,
  onConfirm
}: SettingsConfirmDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const descId = useId();
  const close = () => {
    if (!busy) onCancel();
  };
  const dialogRef = useDialogFocus({
    enabled: open,
    onClose: close,
    initialFocus: "[data-safe-cancel]"
  });

  if (!open) return null;

  const badgeTone =
    tone === "danger"
      ? "bg-red-bg text-red"
      : tone === "primary"
        ? "bg-active text-blue"
        : "bg-amber-bg text-amber";
  const confirmTone =
    tone === "danger"
      ? "oc-button--danger"
      : tone === "primary"
        ? "oc-button--primary"
        : "bg-amber-bg text-amber";
  const Icon = tone === "danger" ? AlertTriangle : ShieldAlert;

  const content = (
    <div
      className="oc-dialog-backdrop fixed inset-0 z-[220] flex items-center justify-center p-4"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        data-settings-confirm-dialog
        className="oc-dialog-surface flex max-h-[90vh] w-[460px] max-w-full select-text flex-col overflow-y-auto"
      >
        <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-1">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${badgeTone}`}>
              <Icon size={17} aria-hidden />
            </span>
            <h2 id={titleId} className="m-0 text-[16px] font-semibold tracking-[-0.01em] text-fg">
              {title}
            </h2>
          </div>
          <button
            type="button"
            disabled={busy}
            className="-mr-1.5 -mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50"
            title={t("common.close")}
            aria-label={t("common.close")}
            onClick={close}
          >
            <X size={17} aria-hidden />
          </button>
        </div>

        <div className="px-6 pt-3.5 pb-5">
          {description && (
            <div id={descId} className="m-0 text-[13px] leading-[1.65] text-fg-muted">
              {description}
            </div>
          )}
          {children && <div className={description ? "mt-3" : ""}>{children}</div>}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 px-6 pb-4">
          <button
            type="button"
            data-safe-cancel
            disabled={busy}
            className="oc-button oc-button--subtle px-3.5 py-1.5 text-[12.5px] disabled:opacity-50"
            onClick={close}
          >
            {cancelLabel ?? t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={confirmDisabled || busy}
            aria-busy={busy || undefined}
            className={`oc-button px-3.5 py-1.5 text-[12.5px] disabled:opacity-50 ${confirmTone}`}
            onClick={onConfirm}
          >
            {busy && <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden />}
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
