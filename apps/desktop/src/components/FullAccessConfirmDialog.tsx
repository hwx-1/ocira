import React from "react";
import { useDialogFocus } from "../lib/dialog-focus";
import { ShieldAlert, X } from "lucide-react";
import { t, useI18n } from "../lib/i18n";

export interface FullAccessConfirmDialogProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/** 切换至「完全访问」权限档位时的风险确认弹窗 */
export function FullAccessConfirmDialog({ open, onCancel, onConfirm }: FullAccessConfirmDialogProps) {
  useI18n();

  const dialogRef = useDialogFocus({ onClose: onCancel, enabled: open, initialFocus: "[data-safe-cancel]" });

  if (!open) return null;

  return (
    <div
      className="oc-dialog-backdrop fixed inset-0 z-[90] flex items-center justify-center p-5"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="full-access-dialog-title"
        className="oc-dialog-surface flex max-h-[90vh] w-[460px] max-w-full select-text flex-col overflow-hidden"
      >
        <div className="flex items-start justify-between px-6 pt-5 pb-1">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-amber-bg text-amber">
              <ShieldAlert size={17} />
            </span>
            <h2 id="full-access-dialog-title" className="m-0 text-[16px] font-semibold tracking-[-0.01em] text-fg">
              {t("composer.permission.fullAccessDialogTitle")}
            </h2>
          </div>
          <button
            type="button"
            className="-mr-1.5 -mt-1 flex h-7 w-7 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
            title={t("common.close")}
            aria-label={t("common.close")}
            onClick={onCancel}
          >
            <X size={17} />
          </button>
        </div>

        <div className="px-6 pt-3.5 pb-5">
          <p className="m-0 text-[13px] leading-[1.65] text-fg-muted">
            {t("composer.permission.fullAccessDialogIntro")}
          </p>
          <ul className="mt-3 mb-0 space-y-2 rounded-lg bg-amber-bg px-4 py-3 text-[12.5px] leading-[1.6] text-fg">
            <li>• {t("composer.permission.fullAccessDialogRisk1")}</li>
            <li>• {t("composer.permission.fullAccessDialogRisk2")}</li>
            <li>• {t("composer.permission.fullAccessDialogRisk3")}</li>
          </ul>
        </div>

        <div className="flex items-center justify-end gap-2 px-6 pb-4">
          <button
            type="button"
            data-safe-cancel
            className="oc-button oc-button--subtle px-3.5 py-1.5 text-[12.5px]"
            onClick={onCancel}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="oc-button bg-amber-bg px-3.5 py-1.5 text-[12.5px] text-amber"
            onClick={onConfirm}
          >
            {t("composer.permission.fullAccessDialogConfirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
