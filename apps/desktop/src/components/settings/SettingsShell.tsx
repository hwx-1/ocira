import React, { useMemo, useState } from "react";
import { Search } from "lucide-react";
import type { CloudSession } from "@myagent/protocol-sdk";
import { useDaemonSettings } from "../../hooks/useDaemonSettings";
import { usePrefs } from "../../hooks/usePrefs";
import { t, useI18n } from "../../lib/i18n";
import type { AccountOverview } from "../../lib/workspace-types";
import { SettingsProvider } from "./context";
import { Note } from "./primitives";
import { GROUPS, SECTIONS, type SectionId } from "./registry";

interface SettingsShellProps {
  connected: boolean;
  overview: AccountOverview | null;
  session: CloudSession | null;
  onRefreshLocal: () => void;
  onManageModels: () => void;
  onLogout: () => void;
  onOpenWeb: () => void;
}

/** Codex 式设置页外壳：左侧 4 组 21 个分区 + 搜索，右侧渲染当前分区 */
export function SettingsShell(props: SettingsShellProps) {
  useI18n();
  const daemon = useDaemonSettings(props.connected);
  const { prefs, update } = usePrefs();
  const [active, setActive] = useState<SectionId>("general");
  const [query, setQuery] = useState("");

  const value = useMemo(
    () => ({
      daemon,
      prefs,
      updatePrefs: update,
      connected: props.connected,
      overview: props.overview,
      session: props.session,
      onRefreshLocal: props.onRefreshLocal,
      onManageModels: props.onManageModels,
      onLogout: props.onLogout,
      onOpenWeb: props.onOpenWeb
    }),
    [daemon, prefs, update, props.connected, props.overview, props.session, props.onRefreshLocal, props.onManageModels, props.onLogout, props.onOpenWeb]
  );

  const keyword = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      SECTIONS.filter((section) => {
        if (!keyword) return true;
        const label = t(`settings.section.${section.id}`).toLowerCase();
        return label.includes(keyword) || section.id.toLowerCase().includes(keyword);
      }),
    [keyword]
  );
  const current = visible.find((section) => section.id === active) ?? visible[0] ?? SECTIONS[0];

  return (
    <SettingsProvider value={value}>
      <div className="flex min-h-0 min-w-0 flex-1 bg-surface">
        <aside className="flex w-[248px] shrink-0 flex-col border-r border-line bg-sidebar px-2.5 py-3">
          <div className="mb-2 px-2 text-sm font-semibold text-fg">{t("settings.title")}</div>
          <div className="relative mb-3 px-1">
            <Search size={13} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fg-faint" />
            <input
              className="w-full rounded-lg border border-line bg-surface py-1.5 pr-2 pl-7 text-xs text-fg outline-none focus:border-amber-border"
              value={query}
              placeholder={t("settings.search")}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <nav className="min-h-0 flex-1 overflow-y-auto">
            {GROUPS.map((group) => {
              const items = visible.filter((section) => section.group === group.id);
              if (items.length === 0) return null;
              return (
                <div key={group.id} className="mb-3">
                  <div className="mb-1 px-2 text-[11px] text-fg-faint">{t(group.labelKey)}</div>
                  {items.map((section) => {
                    const Icon = section.icon;
                    const selected = section.id === current.id;
                    return (
                      <button
                        key={section.id}
                        type="button"
                        className={`flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] ${
                          selected ? "bg-active font-semibold text-fg" : "text-fg hover:bg-hover"
                        }`}
                        onClick={() => setActive(section.id)}
                      >
                        <Icon size={15} className="shrink-0 text-fg-muted" />
                        <span className="min-w-0 flex-1 truncate">{t(`settings.section.${section.id}`)}</span>
                      </button>
                    );
                  })}
                </div>
              );
            })}
            {visible.length === 0 && <div className="px-2 py-2 text-xs text-fg-faint">{t("common.empty")}</div>}
          </nav>
        </aside>

        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-[760px] px-7 py-7">
            {daemon.error && <Note tone="err">{daemon.error}</Note>}
            <current.Component />
          </div>
        </div>
      </div>
    </SettingsProvider>
  );
}
