import React, { useId } from "react";
import { createPortal } from "react-dom";
import type { ApprovalPolicy } from "@myagent/protocol-sdk";
import { useDialogFocus } from "../lib/dialog-focus";
import { ArrowRight, FolderOpen, LockKeyhole, Monitor, ShieldAlert, SquareTerminal, X } from "lucide-react";
import "../styles/access-dialog.css";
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

  const rows = [
    [SquareTerminal, "Terminal", "Risk1"],
    [FolderOpen, "Files", "Policy"],
    [Monitor, "Computer", "Risk3"],
    [LockKeyhole, "Manual", "StillAsk"]
  ] as const;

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
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={introId}
        className="oc-dialog-surface access-dialog"
      >
        <header>
          <span className="access-symbol"><ShieldAlert size={22} aria-hidden /></span>
          <div>
            <h2 id={titleId}>{t("composer.permission.fullAccessDialogTitle")}</h2>
            <p id={introId}>
              {t("composer.permission.fullAccessDialogIntro")}
              {resumeCurrentTask && <> {t("composer.permission.fullAccessDialogResume")}</>}
            </p>
          </div>
          <button type="button" className="access-dismiss" aria-label={t("common.close")} onClick={onCancel}>
            <X size={17} aria-hidden />
          </button>
        </header>
        <div className="access-scroll">
          <div className="access-shift">
            <span>{t("configuration.policy")}</span>
            {policy !== "local-auto" && <><span>{t(approvalLabelKey[policy])}</span><ArrowRight size={15} aria-hidden /></>}
            <strong>{t(approvalLabelKey["local-auto"])}</strong>
          </div>
          <dl>
            {rows.map(([Icon, label, copy]) => <div key={label}>
              <dt><Icon size={17} aria-hidden />{t("composer.permission.fullAccessDialog" + label)}</dt>
              <dd>{t("composer.permission.fullAccessDialog" + copy)}</dd>
            </div>)}
          </dl>
        </div>
        <footer>
          <button type="button" data-safe-cancel className="oc-button" onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button type="button" className="oc-button access-confirm" disabled={confirmDisabled} onClick={onConfirm}>
            {t("composer.permission.fullAccessDialogConfirm")}
          </button>
        </footer>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(dialog, document.body) : dialog;
}
