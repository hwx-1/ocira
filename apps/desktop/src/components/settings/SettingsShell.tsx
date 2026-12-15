import React, { Component, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, Loader2, Menu, RefreshCw, Search, SearchX, X } from "lucide-react";
import type { CloudSession } from "@myagent/protocol-sdk";
import type { DaemonSettingsState } from "../../hooks/useDaemonSettings";
import { usePrefs } from "../../hooks/usePrefs";
import { useI18n } from "../../lib/i18n";
import type { AccountOverview } from "../../lib/workspace-types";
import type { MemoryManagerProps } from "../MemoryManager";
import { SettingsProvider } from "./context";
import { useDialogFocus } from "../../lib/dialog-focus";
import { GROUPS, SECTIONS, type SectionId } from "./registry";
import { findSettings, moveSetting, resolveSettingRoute } from "./settings-navigation";
import { settingAliases, settingsText } from "./settings-shell-i18n";

export const OPEN_SETTINGS_EVENT = "myagent:open-settings";
export interface OpenSettingsDetail { section?: SectionId }

/** Workspace is the only owner of this event and its route nonce. */
export function openSettings(section?: SectionId) {
  window.dispatchEvent(new CustomEvent<OpenSettingsDetail>(OPEN_SETTINGS_EVENT, { detail: { section } }));
}

export interface SettingsShellProps {
  connected: boolean;
  memoryManager?: MemoryManagerProps;
  onOpenProjectArchive?: () => void;
  onMigrationChanged?: () => void;
  onOpenMigratedProject?: (path: string) => void;
  daemon: DaemonSettingsState & { saving?: boolean; ready?: boolean };
  overview: AccountOverview | null;
  session: CloudSession | null;
  initialSection?: SectionId;
  routeNonce?: number;
  onSectionChange?: (section: SectionId) => void;
  onBack?: () => void;
  onRefreshLocal: () => void;
  onManageModels: () => void;
  onLogout: () => void;
  onOpenWeb: () => void;
}

const SECTION_IDS = SECTIONS.map(section => section.id);
const sectionMap = new Map(SECTIONS.map(section => [section.id, section]));
const SECTION_RAIL_BREAKPOINT = 720;
const BUTTON = "oc-button oc-button--icon oc-button--compact";

class SettingsPaneBoundary extends Component<{ children: React.ReactNode; failure: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.failure : this.props.children; }
}

export function SettingsShell(props: SettingsShellProps) {
  const { lang, t } = useI18n();
  const copy = (key: Parameters<typeof settingsText>[1], vars?: Record<string, string | number>) => settingsText(lang, key, vars);
  const { daemon } = props;
  const { prefs, update } = usePrefs();
  const [active, setActive] = useState<SectionId>(() => resolveSettingRoute(props.initialSection, SECTION_IDS, "account"));
  const lastNonce = useRef(props.routeNonce);
  const [query, setQuery] = useState("");
  const [navOpen, setNavOpen] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [cursor, setCursor] = useState<SectionId | null>(null);
  const [paneAttempt, setPaneAttempt] = useState(0);
  const [retryError, setRetryError] = useState<string | null>(null);
  const titleId = useId();
  const navId = useId();
  const paneId = useId();
  const contentRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const navToggle = useRef<HTMLButtonElement>(null);
  const rowRefs = useRef(new Map<SectionId, HTMLButtonElement>());
  const focusPane = useRef(false);
  const drawerOpen = narrow && navOpen;
  const current = sectionMap.get(active) ?? SECTIONS[0];
  const labelFor = (id: SectionId) => t(`settings.section.${id}`);
  const visibleIds = useMemo(() => findSettings(
    SECTIONS.map(section => ({ id: section.id, label: t(`settings.section.${section.id}`), aliases: settingAliases(section.id) })), query
  ), [query, lang, t]);
  const isSearching = query.trim().length > 0;
  const pointer = cursor && visibleIds.includes(cursor) ? cursor : visibleIds[0];

  const clearSearch = () => { setQuery(""); setCursor(null); };
  const dismissNav = () => {
    setNavOpen(false);
    window.requestAnimationFrame(() => navToggle.current?.focus());
  };
  const handleEscape = () => {
    if (drawerOpen) dismissNav();
    else props.onBack?.();
  };
  const dialogRef = useDialogFocus({ onClose: handleEscape, initialFocus: "[data-settings-search]" });

  useLayoutEffect(() => {
    const node = dialogRef.current;
    if (!node) return;
    const measure = () => setNarrow(node.clientWidth < SECTION_RAIL_BREAKPOINT);
    measure();
    // Match the container query even when app panes shrink without a window resize.
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [dialogRef]);

  useEffect(() => {
    if (lastNonce.current === props.routeNonce) return;
    lastNonce.current = props.routeNonce;
    focusPane.current = true;
    setActive(resolveSettingRoute(props.initialSection, SECTION_IDS, "account"));
    setNavOpen(false);
    setQuery("");
    setCursor(null);
    setPaneAttempt(attempt => attempt + 1);
  }, [props.initialSection, props.routeNonce]);

  useLayoutEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
    if (focusPane.current) {
      focusPane.current = false;
      contentRef.current?.focus({ preventScroll: true });
    }
  }, [active, paneAttempt]);

  const select = useCallback((id: string, jumpFocus = true) => {
    if (!sectionMap.has(id as SectionId)) return;
    const next = id as SectionId;
    if (jumpFocus) focusPane.current = true;
    setQuery("");
    setCursor(null);
    setNavOpen(false);
    if (next === active) {
      focusPane.current = false;
      if (jumpFocus) window.requestAnimationFrame(() => contentRef.current?.focus({ preventScroll: true }));
      return;
    }
    setActive(next);
    props.onSectionChange?.(next);
  }, [active, props.onSectionChange]);

  const openNav = () => {
    setNavOpen(true);
    window.requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
  };

  const onSearchKey = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && query) {
      event.preventDefault(); event.stopPropagation(); clearSearch();
    } else if (event.key === "Enter" && isSearching && pointer) {
      event.preventDefault(); event.stopPropagation(); select(pointer);
    } else if (["ArrowDown", "ArrowUp"].includes(event.key) && visibleIds.length) {
      event.preventDefault();
      const next = isSearching ? moveSetting(visibleIds, cursor, event.key)
        : event.key === "ArrowDown" ? visibleIds[0] : visibleIds.at(-1);
      if (next) {
        setCursor(next);
        rowRefs.current.get(next)?.focus();
      }
    }
  };

  const value = useMemo(() => ({
    daemon, prefs, updatePrefs: update, connected: props.connected,
    memoryManager: props.memoryManager, onOpenProjectArchive: props.onOpenProjectArchive,
    onMigrationChanged: props.onMigrationChanged, onOpenMigratedProject: props.onOpenMigratedProject,
    overview: props.overview, session: props.session,
    onRefreshLocal: props.onRefreshLocal, onManageModels: props.onManageModels, onLogout: props.onLogout,
    onOpenWeb: props.onOpenWeb, onNavigate: select
  }), [daemon, prefs, update, props.connected, props.memoryManager, props.onOpenProjectArchive,
    props.onMigrationChanged, props.onOpenMigratedProject, props.overview, props.session, props.onRefreshLocal, props.onManageModels, props.onLogout, props.onOpenWeb, select]);

  const displayName = prefs.nickname.trim() || props.session?.user.displayName || props.session?.user.email || props.overview?.device.name || "Ocira";
  const avatarText = Array.from(displayName)[0]?.toUpperCase() ?? "O";
  const shellError = retryError || daemon.error;
  const status = !props.connected ? copy("offline") : daemon.saving ? copy("applying") : (daemon.loading || daemon.ready === false) ? copy("loading") : null;

  const renderNavItem = (id: SectionId) => {
    const section = sectionMap.get(id);
    if (!section) return null;
    const Icon = section.icon;
    const selected = id === current.id;
    return <button type="button" key={id} data-settings-route={id} aria-current={selected ? "page" : undefined}
      aria-controls={paneId} title={labelFor(id)}
      ref={node => { if (node) rowRefs.current.set(id, node); else rowRefs.current.delete(id); }}
      onClick={() => select(id, true)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === "Escape" && isSearching) {
          event.preventDefault(); event.stopPropagation(); clearSearch(); searchRef.current?.focus();
          return;
        }
        const next = moveSetting(visibleIds, id, event.key);
        if (!next) return;
        event.preventDefault(); setCursor(next); rowRefs.current.get(next)?.focus();
      }}
      className={`flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] ${selected ? "bg-active font-semibold text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"}`}>
      <Icon size={15} className="shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{labelFor(id)}</span>
      {isSearching && <span className="max-w-[72px] shrink-0 truncate text-[10px] font-normal text-fg-faint">
        {t(`settings.group.${section.group}`)}
      </span>}
    </button>;
  };

  return (
    <SettingsProvider value={value}>
      <div className="oc-dialog-backdrop fixed inset-0 z-[90] flex items-center justify-center p-2 sm:p-4" role="presentation"
        onMouseDown={event => { if (event.currentTarget === event.target) props.onBack?.(); }}>
        <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} data-settings-shell
          className="oc-dialog-surface @container relative flex h-[min(780px,calc(100dvh-1rem))] w-[1080px] max-w-full overflow-hidden"
          onKeyDown={event => {
            if (event.defaultPrevented || event.nativeEvent.isComposing) return;
            if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
              event.preventDefault(); event.stopPropagation();
              if (narrow) openNav(); else searchRef.current?.focus();
            }
          }}>
          {drawerOpen && <button type="button" tabIndex={-1} aria-hidden="true"
            className="absolute inset-0 z-20 bg-black/25 @min-[720px]:hidden" onClick={dismissNav} />}

          <aside id={navId} aria-label={t("settings.title")} aria-hidden={narrow && !drawerOpen ? true : undefined}
            inert={narrow && !drawerOpen}
            className={`absolute inset-y-0 left-0 z-30 flex w-[min(260px,85%)] shrink-0 flex-col bg-sidebar px-3 pt-3 pb-2
              motion-safe:transition-transform @min-[720px]:visible @min-[720px]:static @min-[720px]:z-auto @min-[720px]:w-[230px] @min-[720px]:translate-x-0
              ${drawerOpen ? "translate-x-0" : "invisible -translate-x-full"}`}>
            <div className="mb-2 flex shrink-0 items-center justify-between gap-1">
              <button type="button" className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-[12px] font-medium text-fg hover:bg-hover ${props.onBack ? "" : "invisible"}`}
                onClick={props.onBack} disabled={!props.onBack}>
                <ArrowLeft size={14} aria-hidden />{t("settings.back")}
              </button>
              <button type="button" className={`${BUTTON} @min-[720px]:hidden`} onClick={dismissNav}
                aria-label={copy("closeSections")}><X size={15} /></button>
            </div>

            <label className="oc-field mb-2 flex shrink-0 items-center gap-1.5 px-2 py-1.5">
              <Search size={13} className="shrink-0 text-fg-muted" aria-hidden />
              <input ref={searchRef} type="search" data-settings-search aria-keyshortcuts="Meta+F Control+F"
                aria-label={t("settings.search")} value={query} placeholder={t("settings.search")}
                className="oc-field-inner min-w-0 flex-1 text-xs [&::-webkit-search-cancel-button]:hidden"
                onChange={event => { setQuery(event.target.value); setCursor(null); }}
                onKeyDown={onSearchKey} />
              {query ? <button type="button" aria-label={t("settings.clearSearch")} title={t("settings.clearSearch")}
                className="rounded p-0.5 text-fg-muted hover:bg-hover"
                onClick={() => { clearSearch(); searchRef.current?.focus(); }}><X size={12} /></button>
                : <kbd className="hidden shrink-0 whitespace-nowrap text-[9.5px] text-fg-faint @min-[720px]:inline" title={copy("shortcut")}>⌘ F</kbd>}
            </label>

            {!isSearching && <button type="button" data-settings-route="account" aria-current={active === "account" ? "page" : undefined}
              aria-label={labelFor("account")} title={displayName} onClick={() => select("account", true)}
              onKeyDown={event => {
                if (event.key !== "ArrowDown") return;
                event.preventDefault();
                rowRefs.current.get(SECTION_IDS[1])?.focus();
              }}
              ref={node => { if (node) rowRefs.current.set("account", node); else rowRefs.current.delete("account"); }}
              className={`mb-2 flex min-h-9 w-full min-w-0 shrink-0 items-center gap-2 rounded-md px-2 py-1 text-left ${active === "account" ? "bg-active" : "hover:bg-hover"}`}>
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-accent text-[11px] font-semibold text-accent-contrast" aria-hidden>
                {avatarText}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-semibold text-fg">{displayName}</span>
                <span className="block truncate text-[10.5px] text-fg-muted">{labelFor("account")}</span>
              </span>
              <ChevronRight size={13} className="shrink-0 text-fg-faint" aria-hidden />
            </button>}

            <nav aria-label={isSearching ? copy("results") : t("settings.title")} className="min-h-0 flex-1 overflow-y-auto pb-2">
              {isSearching ? (
                <div>
                  <div className="px-2 py-1 text-[10.5px] text-fg-muted" role="status">
                    {copy("count", { count: visibleIds.length })}
                  </div>
                  {visibleIds.map(renderNavItem)}
                  {visibleIds.length > 0 ? <p className="m-0 mt-2 px-2 text-[10px] text-fg-faint">{copy("keyboard")}</p>
                    : <div className="grid justify-items-center gap-2 px-3 py-6 text-center">
                      <SearchX size={18} className="text-fg-faint" aria-hidden />
                      <p className="m-0 break-words text-xs leading-relaxed text-fg-muted">{t("settings.noResults", { query })}</p>
                      <button type="button" className="rounded text-[11.5px] text-blue hover:underline"
                        onClick={() => { clearSearch(); searchRef.current?.focus(); }}>{t("settings.clearSearch")}</button>
                    </div>}
                </div>
              ) : GROUPS.map(group => {
                const items = SECTIONS.filter(section => section.group === group.id && section.id !== "account");
                if (!items.length) return null;
                return <div key={group.id} className="mb-2">
                  <div className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium text-fg-faint">{t(group.labelKey)}</div>
                  {items.map(section => renderNavItem(section.id))}
                </div>;
              })}
            </nav>
            {props.overview?.device.version && <div className="shrink-0 px-2 pt-0.5 text-[10.5px] text-fg-faint">v{props.overview.device.version}</div>}
          </aside>

          <div inert={drawerOpen} aria-hidden={drawerOpen ? true : undefined} className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
            <header className="flex min-h-11 shrink-0 items-center gap-2 px-3 py-1.5 @min-[720px]:px-5">
              <button ref={navToggle} type="button" className={`${BUTTON} @min-[720px]:hidden`} onClick={openNav}
                aria-expanded={drawerOpen} aria-controls={navId} aria-label={copy("openSections")} title={copy("openSections")}>
                <Menu size={16} />
              </button>
              <h1 id={titleId} className="m-0 shrink-0 text-[13px] font-semibold text-fg">{t("settings.title")}</h1>
              <ChevronRight size={13} className="shrink-0 text-fg-faint" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-xs text-fg-muted" aria-label={copy("currentSection")}>{labelFor(active)}</span>
              {props.onBack && <button type="button" className={BUTTON} aria-label={t("common.close")} title={t("common.close")} onClick={props.onBack}><X size={16} /></button>}
            </header>

            <main ref={contentRef} id={paneId} aria-label={labelFor(active)} tabIndex={-1}
              className="min-h-0 min-w-0 flex-1 overflow-y-auto focus:outline-none" data-settings-section={active}>
              <div className="mx-auto w-full max-w-[720px] px-4 pt-3 pb-7 @min-[720px]:px-8 @min-[720px]:pt-5">
                {shellError && <div className="mb-3 flex flex-wrap items-start gap-2 rounded-lg bg-red-bg px-3 py-2 text-xs text-red" role="alert">
                  <p className="m-0 min-w-0 flex-1 whitespace-pre-wrap break-words leading-relaxed">{shellError}</p>
                  <button type="button" className={BUTTON} onClick={() => {
                    setRetryError(null);
                    void daemon.refresh().catch(error => setRetryError(error instanceof Error ? error.message : String(error)));
                  }} disabled={!props.connected || daemon.loading || daemon.saving}
                    aria-label={copy("refreshEngine")} title={copy("refreshEngine")}><RefreshCw size={13} /></button>
                </div>}
                {!shellError && status && <p className="m-0 mb-3 flex items-center gap-1.5 text-xs text-fg-muted" role="status">
                  {(daemon.loading || daemon.saving) && props.connected && <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden />}{status}
                </p>}
                <SettingsPaneBoundary key={`${active}:${paneAttempt}`} failure={
                  <div className="grid justify-items-start gap-2 rounded-lg bg-subtle p-3 text-xs text-fg-muted" role="alert">
                    <span>{copy("loadFailed")}</span>
                    <button type="button" className="oc-button oc-button--compact oc-button--subtle" onClick={() => setPaneAttempt(value => value + 1)}>
                      {copy("retrySection")}
                    </button>
                    <span>{copy("reloadSection")}</span>
                  </div>
                }>
                  <Suspense fallback={<p className="m-0 flex items-center gap-2 py-3 text-xs text-fg-muted" role="status">
                    <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden />{t("common.loading")}
                  </p>}>
                    <current.Component />
                  </Suspense>
                </SettingsPaneBoundary>
              </div>
            </main>
          </div>
        </div>
      </div>
    </SettingsProvider>
  );
}
