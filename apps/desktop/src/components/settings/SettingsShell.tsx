import React, { Component, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Maximize2, Minimize2, ArrowLeft, ChevronDown, ChevronRight, Loader2, Menu, RefreshCw, Search, SearchX, X } from "lucide-react";
import type { DesktopCloudAccount } from "@myagent/protocol-sdk";
import type { DaemonSettingsState } from "../../hooks/useDaemonSettings";
import { usePrefs } from "../../hooks/usePrefs";
import { resolveTheme, themePalette } from "../../lib/prefs";
import { useI18n } from "../../lib/i18n";
import type { AccountOverview } from "../../lib/workspace-types";
import type { MemoryManagerProps } from "../MemoryManager";
import { SettingsProvider } from "./context";
import { useDialogFocus } from "../../lib/dialog-focus";
import { GROUPS, SECTIONS, type GroupId, type SectionId } from "./registry";
import { findSettings, moveSetting, resolveSettingRoute } from "./settings-navigation";
import "../../styles/settings.css";
import { settingAliases, settingDestination, settingsText } from "./settings-shell-i18n";

export interface SettingsShellProps {
  connected: boolean;
  memoryManager?: MemoryManagerProps;
  onOpenProjectArchive?: () => void;
  onMigrationChanged?: () => void;
  onOpenMigratedProject?: (path: string) => void;
  daemon: DaemonSettingsState & { saving?: boolean; ready?: boolean };
  overview: AccountOverview | null;
  session: DesktopCloudAccount | null;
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
function initialGroups(section: SectionId): GroupId[] {
  const group = sectionMap.get(section)?.group;
  if (group === "coding") return ["integrations", "coding"];
  if (group === "archived") return ["personal", "archived"];
  return ["personal", "integrations"];
}

const BUTTON = "oc-button oc-button--icon oc-button--compact";

class SettingsPaneBoundary extends Component<{ children: React.ReactNode; failure: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.failure : this.props.children; }
}

export function SettingsShell(props: SettingsShellProps) {
  const [fullPage, setFullPage] = useState(() => {
    try { return localStorage.getItem("myagent.desktop.settingsPage") !== "dialog"; }
    catch { return true; }
  });
  const { lang, t } = useI18n();
  const copy = (key: Parameters<typeof settingsText>[1], vars?: Record<string, string | number>) => settingsText(lang, key, vars);
  const { daemon } = props;
  const { prefs, update } = usePrefs();
  const mode = resolveTheme(prefs.theme);
  const palette = themePalette(prefs, mode);
  const [active, setActive] = useState<SectionId>(() => resolveSettingRoute(props.initialSection, SECTION_IDS, "account"));
  const [expanded, setExpanded] = useState(() => initialGroups(active));
  const [tabRequest, setTabRequest] = useState<{ value: string; from?: string }>();
  const lastNonce = useRef(props.routeNonce);
  const [headingActions, setHeadingActions] = useState<HTMLSpanElement | null>(null);
  const [query, setQuery] = useState("");
  const [navOpen, setNavOpen] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [cursor, setCursor] = useState<SectionId | null>(null);
  const [paneAttempt, setPaneAttempt] = useState(0);
  const [retryError, setRetryError] = useState<string | null>(null);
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
  const isSearching = query.trim().length > 0;
  const visibleIds = useMemo(() => isSearching ? findSettings(
    SECTIONS.map(section => ({ id: section.id, label: t(`settings.section.${section.id}`), aliases: settingAliases(section.id) })), query
  ) : SECTIONS.filter(section => section.id === "account" || expanded.includes(section.group)).map(section => section.id),
  [isSearching, query, lang, t, expanded]);
  const pointer = cursor && visibleIds.includes(cursor) ? cursor : visibleIds[0];

  const clearSearch = () => { setQuery(""); setCursor(null); };
  const dismissNav = () => {
    setNavOpen(false);
    clearSearch();
    window.requestAnimationFrame(() => navToggle.current?.focus());
  };
  const handleEscape = () => {
    if (query) { clearSearch(); searchRef.current?.focus(); }
    else if (drawerOpen) dismissNav();
    else props.onBack?.();
  };
  const dialogRef = useDialogFocus({
    onClose: handleEscape,
    initialFocus: narrow && !drawerOpen ? ".settings-heading [aria-controls]" : "[data-settings-search]"
  });

  useLayoutEffect(() => {
    const node = dialogRef.current;
    if (!node) return;
    const measure = () => {
      const compact = node.clientWidth < SECTION_RAIL_BREAKPOINT;
      setNarrow(compact);
      if (!compact) setNavOpen(false);
    };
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

  useLayoutEffect(() => {
    if (drawerOpen) {
      searchRef.current?.focus({ preventScroll: true });
    } else if (narrow && !dialogRef.current?.contains(document.activeElement)) {
      navToggle.current?.focus({ preventScroll: true });
    }
  }, [dialogRef, narrow, drawerOpen]);

  useEffect(() => {
    if (lastNonce.current === props.routeNonce) return;
    lastNonce.current = props.routeNonce;
    focusPane.current = true;
    const next = resolveSettingRoute(props.initialSection, SECTION_IDS, "account");
    setActive(next);
    setTabRequest(undefined);
    setExpanded(initialGroups(next));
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

  useLayoutEffect(() => {
    if (!isSearching && (!narrow || drawerOpen)) {
      rowRefs.current.get(active)?.scrollIntoView?.({ block: "nearest" });
    }
  }, [active, isSearching, narrow, drawerOpen, paneAttempt]);

  const select = useCallback((id: string, tab?: string) => {
    const section = sectionMap.get(id as SectionId);
    if (!section) return;
    focusPane.current = true;
    setQuery("");
    setCursor(null);
    setNavOpen(false);
    if (section.id !== "account") {
      setExpanded(groups => groups.includes(section.group) ? groups : [...groups, section.group]);
    }
    if (section.id === active) {
      if (tab) {
        setTabRequest({ value: tab });
        contentRef.current?.scrollTo(0, 0);
      }
      focusPane.current = false;
      window.requestAnimationFrame(() => contentRef.current?.focus({ preventScroll: true }));
      return;
    }
    setTabRequest(tab ? { value: tab, from: active } : undefined);
    setActive(section.id);
    props.onSectionChange?.(section.id);
  }, [active, props.onSectionChange]);

  const openNav = () => setNavOpen(true);

  const onSearchKey = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && query) {
      event.preventDefault(); event.stopPropagation(); clearSearch();
    } else if (event.key === "Enter" && isSearching && pointer) {
      event.preventDefault(); event.stopPropagation(); select(pointer, settingDestination(pointer, query)?.tab);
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
    onOpenWeb: props.onOpenWeb, onNavigate: select, tabRequest, headingActions
  }), [daemon, prefs, update, props.connected, props.memoryManager, props.onOpenProjectArchive,
    props.onMigrationChanged, props.onOpenMigratedProject, props.overview, props.session, props.onRefreshLocal, props.onManageModels, props.onLogout, props.onOpenWeb, select, tabRequest, headingActions]);

  const displayName = prefs.nickname.trim() || props.session?.user.displayName || props.session?.user.email || props.session?.user.phone || props.overview?.device.name || "Ocira";
  const avatarText = Array.from(displayName)[0]?.toUpperCase() ?? "O";
  const shellError = retryError || daemon.error;
  const status = !props.connected ? copy("offline") : daemon.saving ? copy("applying") : (daemon.loading || daemon.ready === false) ? copy("loading") : null;

  const renderNavItem = (id: SectionId) => {
    const section = sectionMap.get(id);
    if (!section) return null;
    const Icon = section.icon;
    const selected = id === current.id;
    const destination = settingDestination(id, query);
    const account = id === "account" && !isSearching;
    return <button type="button" key={id} data-settings-route={id} aria-current={selected ? "page" : undefined}
      aria-controls={paneId} title={account ? [displayName, props.overview?.device.version && `v${props.overview.device.version}`].filter(Boolean).join(" · ") : labelFor(id)}
      aria-label={labelFor(id)} data-highlighted={(isSearching ? pointer === id : selected) || undefined}
      onFocus={() => { if (isSearching) setCursor(id); }}
      ref={node => { if (node) rowRefs.current.set(id, node); else rowRefs.current.delete(id); }}
      onClick={() => select(id, destination?.tab)}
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
      className={`settings-route${account ? " settings-account" : isSearching ? " settings-result" : ""}`}>
      {account ? <span className="oc-pref-avatar" aria-hidden>{avatarText}</span> : <Icon size={17} strokeWidth={1.8} aria-hidden />}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{account ? displayName : labelFor(id)}</span>
        {account && <small>{labelFor("account")}</small>}
        {isSearching && <small className="block truncate">{t(destination?.label ?? `settings.group.${section.group}`)}</small>}
      </span>
      {account && <ChevronRight size={16} aria-hidden />}
    </button>;
  };

  return (
    <SettingsProvider value={value}>
      <div className="oc-dialog-backdrop fixed inset-0 z-[90] flex items-center justify-center p-2 sm:p-4" role="presentation"
        onMouseDown={event => { if (event.currentTarget === event.target) props.onBack?.(); }}>
        <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={t("settings.title")} data-settings-shell data-full-page={fullPage}
          data-custom-colors={Boolean(palette.foreground || palette.background || palette.sidebarBackground || palette.themeContrast != null) || undefined}
          data-custom-accent={Boolean(palette.accentColor || palette.accent !== "ink" || prefs[mode === "dark" ? "darkPalette" : "lightPalette"].accent) || undefined}
          className="oc-dialog-surface oc-settings @container relative flex h-[min(780px,calc(100dvh-2rem))] w-[1080px] max-w-full overflow-hidden"
          onKeyDown={event => {
            if (event.defaultPrevented || event.nativeEvent.isComposing) return;
            if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
              event.preventDefault(); event.stopPropagation();
              if (narrow && !drawerOpen) openNav();
              else {
                searchRef.current?.focus({ preventScroll: true });
                searchRef.current?.select();
              }
            }
          }}>
          {drawerOpen && <button type="button" tabIndex={-1} aria-hidden="true"
            className="absolute inset-0 z-20 bg-black/25 @min-[720px]:hidden" onClick={dismissNav} />}

          <aside data-tauri-drag-region id={navId} aria-label={t("settings.title")} aria-hidden={narrow && !drawerOpen ? true : undefined}
            inert={narrow && !drawerOpen}
            className={`settings-rail ${drawerOpen ? "is-open" : ""}`}>
            <div className="settings-rail-top">
              {props.onBack && <button type="button" className={BUTTON} onClick={props.onBack} title={t("settings.back")} aria-label={t("settings.back")}>
                <ArrowLeft size={19} aria-hidden />
              </button>}
              <h1>{t("settings.title")}</h1>
              <button type="button" className={`${BUTTON} @min-[720px]:hidden`} onClick={dismissNav}
                aria-label={copy("closeSections")}><X size={18} /></button>
            </div>

            <label className="settings-search oc-field">
              <Search size={16} className="shrink-0 text-fg-muted" aria-hidden />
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

            <nav aria-label={isSearching ? copy("results") : t("settings.title")} className="settings-nav">
              {isSearching ? (
                <div>
                  <div className="px-2 py-1 text-xs text-fg-muted" role="status">
                    {copy("count", { count: visibleIds.length })}
                  </div>
                  {visibleIds.map(renderNavItem)}
                  {visibleIds.length > 0 ? <p className="m-0 mt-2 px-2 text-[11px] text-fg-faint">{copy("keyboard")}</p>
                    : <div className="grid justify-items-center gap-2 px-3 py-6 text-center">
                      <SearchX size={30} className="text-fg-faint" aria-hidden />
                      <strong className="text-sm font-medium">{t("settings.empty")}</strong>
                      <p className="m-0 text-xs text-fg-muted">{t("settings.tryAnother")}</p>
                      <button type="button" className="rounded text-[11.5px] text-blue hover:underline"
                        onClick={() => { clearSearch(); searchRef.current?.focus(); }}>{t("settings.clearSearch")}</button>
                    </div>}
                </div>
              ) : GROUPS.map(group => {
                const items = SECTIONS.filter(section => section.group === group.id && section.id !== "account");
                if (!items.length) return null;
                const open = expanded.includes(group.id);
                const Toggle = open ? ChevronDown : ChevronRight;
                return <div key={group.id} className="settings-nav-group">
                  <button type="button" className="settings-group-toggle" aria-expanded={open}
                    aria-controls={`${navId}-${group.id}`}
                    onClick={() => setExpanded(groups => open ? groups.filter(id => id !== group.id) : [...groups, group.id])}>
                    {t(group.labelKey)}<Toggle size={14} aria-hidden />
                  </button>
                  <div id={`${navId}-${group.id}`} hidden={!open}>
                    {items.map(section => renderNavItem(section.id))}
                  </div>
                </div>;
              })}
            </nav>
            {!isSearching && <div className="settings-rail-footer">{renderNavItem("account")}</div>}
          </aside>

          <div inert={drawerOpen} aria-hidden={drawerOpen ? true : undefined} className="settings-pane">
            <header className="settings-heading" data-tauri-drag-region>
              <button ref={navToggle} type="button" className={`${BUTTON} @min-[720px]:hidden`} onClick={openNav}
                aria-expanded={drawerOpen} aria-controls={navId} aria-label={copy("openSections")} title={copy("openSections")}>
                <Menu size={21} />
              </button>
              <h2>{labelFor(active)}</h2>
              {(active === "computerUse" || active === "plugins") &&
                <span className={active === "plugins" ? "settings-plugin-actions" : "settings-heading-actions"} ref={setHeadingActions} />}
              <button type="button" className={BUTTON + " settings-size"} aria-pressed={fullPage}
                aria-label={lang === "en" ? "Full page settings" : "全屏设置"}
                title={lang === "en" ? "Full page settings" : "全屏设置"} onClick={() => {
                  setFullPage(!fullPage);
                  try { localStorage.setItem("myagent.desktop.settingsPage", fullPage ? "dialog" : "full"); }
                  catch { /* Session only. */ }
                }}>
                {fullPage ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
              </button>
              {props.onBack && <button type="button" className={`${BUTTON} settings-close`} aria-label={t("common.close")} title={t("common.close")} onClick={props.onBack}><X size={18} /></button>}
            </header>

            <main ref={contentRef} id={paneId} aria-label={labelFor(active)} tabIndex={-1}
              className="settings-main focus:outline-none" data-settings-section={active}>
              <div className="settings-body">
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
