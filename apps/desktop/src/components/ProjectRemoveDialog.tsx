import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FolderMinus, Loader2 } from "lucide-react";
import { useDialogFocus } from "../lib/dialog-focus";
import { useI18n } from "../lib/i18n";
import { baseName, type ProjectInfo } from "../lib/workspace-types";

interface Props {
  project: ProjectInfo;
  projects: ProjectInfo[];
  connected: boolean;
  onClose: () => void;
  onConfirm: (path: string) => Promise<unknown>;
}

export function ProjectRemoveDialog({ project, projects, connected, onClose, onConfirm }: Props) {
  const { t } = useI18n();
  const title = useId();
  const details = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const cancel = () => { if (!pending.current) onClose(); };
  const dialog = useDialogFocus({ onClose: cancel, initialFocus: "[data-safe-cancel]" });
  const current = projects.some(p => p.path === project.path && p.createdAt === project.createdAt && p.name === project.name);
  const message = !current ? t("projectSidebar.changed") : !connected ? t("nav.engineOffline") : error;

  const remove = async () => {
    if (pending.current || !current || !connected) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await onConfirm(project.path);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error && cause.message || t("projectSidebar.error"));
      pending.current = false;
      setBusy(false);
    }
  };

  const content = (
    <div className="oc-dialog-backdrop fixed inset-0 z-[220] flex items-center justify-center p-4"
      onMouseDown={event => { if (event.target === event.currentTarget) cancel(); }}>
      <div ref={dialog} role="alertdialog" aria-modal="true" aria-labelledby={title} aria-describedby={details}
        aria-busy={busy} className="oc-dialog-surface max-h-[90vh] w-[436px] max-w-full overflow-y-auto p-5">
        <div className="flex items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-red-bg text-red"><FolderMinus size={17} /></span>
          <h2 id={title} className="m-0 text-base font-semibold [overflow-wrap:anywhere]">
            {t("projectSidebar.confirmTitle", { name: project.name || baseName(project.path) })}
          </h2>
        </div>
        <div id={details} className="mt-3 space-y-3 text-[13px] leading-relaxed text-fg-muted">
          <div className="select-text rounded-lg bg-subtle px-3 py-2 font-mono text-xs [overflow-wrap:anywhere]">{project.path}</div>
          <p>{t("projectSidebar.scope")}</p>
          <p>{t("projectSidebar.effects")}</p>
        </div>
        {!busy && message && <p className="mt-3 text-xs text-red" role="alert">{message}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" data-safe-cancel className="oc-button oc-button--subtle" disabled={busy} onClick={cancel}>
            {t("common.cancel")}
          </button>
          <button type="button" className="oc-button oc-button--danger" disabled={busy || !current || !connected} onClick={remove}>
            {busy && <Loader2 className="animate-spin" size={14} />}
            {t(busy ? "projectSidebar.removing" : "projectSidebar.confirm")}
          </button>
        </div>
      </div>
    </div>
  );
  return typeof document === "undefined" ? content : createPortal(content, document.body);
}
