import React from "react";
import { Shapes, UsersRound } from "lucide-react";
import { useI18n } from "../lib/i18n";

/** The roster and its reusable role definitions share one entry, not one identity. */
export function TeamNavigation({ templates = false, disabled, onSwitch }: {
  templates?: boolean;
  disabled?: boolean;
  onSwitch: () => void;
}) {
  const { t } = useI18n();
  return <nav className="flex shrink-0 flex-wrap items-center gap-1 px-4 pb-2 sm:px-5" aria-label={t("nav.experts")}>
    {([false, true] as const).map(isTemplate => {
      const active = templates === isTemplate;
      const Icon = isTemplate ? Shapes : UsersRound;
      const label = t(isTemplate ? "expertLibrary.title" : "team.members");
      return <button key={String(isTemplate)} type="button" aria-current={active ? "page" : undefined}
        disabled={disabled} onClick={active ? undefined : onSwitch}
        className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium disabled:opacity-50 ${active ? "bg-active text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"}`}>
        <Icon size={13} aria-hidden />{label}
      </button>;
    })}
  </nav>;
}
