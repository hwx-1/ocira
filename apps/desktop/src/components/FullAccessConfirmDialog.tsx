import React, { useId } from "react";
import { createPortal } from "react-dom";
import type { ApprovalPolicy } from "@myagent/protocol-sdk";
import { useDialogFocus } from "../lib/dialog-focus";
import { ShieldAlert, X } from "lucide-react";
import { useI18n } from "../lib/i18n";
import { approvalLabelKey } from "../lib/permission-presets";

export interface FullAccessConfirmDialogProps {
  open: boolean;
  policy: ApprovalPolicy;
  resumeCurrentTask?: boolean;
  confirmDisabled?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/** 切换至「完全访问」权限档位时的风险确认弹窗 */
export function FullAccessConfirmDialog({ open, policy, resumeCurrentTask, confirmDisabled, onCancel, onConfirm }: FullAccessConfirmDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const introId = useId();

  const dialogRef = useDialogFocus({ onClose: onCancel, enabled: open, initialFocus: "[data-safe-cancel]" });

  if (!open) return null;

  const dialog = (
    <div
      className="oc-dialog-backdrop fixed inset-0 z-[220] flex items-center justify-center p-4"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={introId}
        className="oc-dialog-surface flex max-h-[90vh] w-[460px] max-w-full select-text flex-col overflow-y-auto"
      >
        <div className="flex items-start justify-between px-6 pt-5 pb-1">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-amber-bg text-amber">
              <ShieldAlert size={17} />
            </span>
            <h2 id={titleId} className="m-0 text-[16px] font-semibold tracking-[-0.01em] text-fg">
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
          <p id={introId} className="m-0 text-[13px] leading-[1.65] text-fg-muted">
            {t("composer.permission.fullAccessDialogIntro")}
            {resumeCurrentTask && <> {t("composer.permission.fullAccessDialogResume")}</>}
          </p>
          <ul className="mt-3 mb-0 space-y-2 rounded-lg bg-amber-bg px-4 py-3 text-[12.5px] leading-[1.6] text-fg">
            <li>• {t("composer.permission.fullAccessDialogRisk1")}</li>
            <li>• {t("composer.permission.fullAccessDialogPolicy")}</li>
            {policy !== "local-auto" && <li>• {t("composer.permission.fullAccessDialogReplace", { policy: t(approvalLabelKey[policy]) })}</li>}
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
            className="oc-button bg-amber-bg px-3.5 py-1.5 text-[12.5px] text-amber disabled:opacity-50"
            disabled={confirmDisabled}
            onClick={onConfirm}
          >
            {t("composer.permission.fullAccessDialogConfirm")}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(dialog, document.body) : dialog;
}
