import React, { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useDialogFocus } from "../lib/dialog-focus";
import { useI18n } from "../lib/i18n";
import "../styles/agent-team.css";

export function TeamNavigation({ templates = false, disabled, onSwitch, members, roles }: {
  templates?: boolean;
  disabled?: boolean;
  onSwitch: () => void;
  members: number;
  roles: number;
}) {
  const { t } = useI18n();
  return <nav className="team-tabs" aria-label={t("nav.experts")}>
    {([false, true] as const).map(isTemplate => {
      const active = templates === isTemplate;
      return <button key={String(isTemplate)} type="button" aria-current={active ? "page" : undefined}
        disabled={disabled} onClick={active ? undefined : onSwitch}>
        {t(isTemplate ? "expertLibrary.title" : "team.members")}<small>{isTemplate ? roles : members}</small>
      </button>;
    })}
  </nav>;
}

/** Keep controls mounted so filters retain focus and state while results update. */
export function TeamPopover({ label, trigger, children, align = "right", className = "oc-button oc-button--icon" }: {
  label: string; trigger: React.ReactNode; children: React.ReactNode;
  align?: "left" | "right"; className?: string;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!anchor.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);
  function close() {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  }
  return <div ref={anchor} className="relative min-w-0" onKeyDown={e => {
    if (open && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
  }}>
    <button ref={button} type="button" className={className} aria-label={label} title={label}
      aria-controls={id} aria-expanded={open} onClick={() => setOpen(!open)}>{trigger}</button>
    <div id={id} hidden={!open} className={`team-menu oc-popover ${align === "left" ? "left-0" : "right-0"}`}
      onClick={e => { if ((e.target as Element).closest("button:not([data-keep-open])")) close(); }}>
      {children}
    </div>
  </div>;
}

export function TeamDialog({ title, onClose, children, actions }: {
  title: string; onClose: () => void; children: React.ReactNode; actions?: React.ReactNode;
}) {
  const { t } = useI18n();
  const ref = useDialogFocus({ onClose, initialFocus: "h3" });
  const id = useId();
  const dialog = <div className="oc-dialog-backdrop fixed inset-0 z-[150] flex items-center justify-center p-4"
    onMouseDown={e => { if (e.currentTarget === e.target) onClose(); }}>
    <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={id}
      className="oc-dialog-surface team-dialog w-[460px] max-w-full overflow-y-auto p-6">
      <header className="mb-4 flex items-center justify-between gap-3">
        <h3 id={id} tabIndex={-1} className="m-0 text-lg font-semibold outline-none">{title}</h3>
        <button type="button" className="oc-button oc-button--icon" aria-label={t("common.close")} onClick={onClose}><X size={17} /></button>
      </header>
      {children}
      {actions && <footer className="mt-6 flex flex-wrap justify-end gap-2">{actions}</footer>}
    </div>
  </div>;
  // Settings use a container query. Mount the backdrop outside its containing block.
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
