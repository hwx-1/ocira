import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Search, SearchX, X } from "lucide-react";
import type { CloudSession } from "@myagent/protocol-sdk";
import type { DaemonSettingsState } from "../../hooks/useDaemonSettings";
import { usePrefs } from "../../hooks/usePrefs";
import { t, useI18n } from "../../lib/i18n";
import type { AccountOverview } from "../../lib/workspace-types";
import { SettingsProvider } from "./context";
import { Note } from "./primitives";
import { GROUPS, SECTIONS, type SectionId } from "./registry";

export const OPEN_SETTINGS_EVENT = "myagent:open-settings";

export interface OpenSettingsDetail {
  section?: SectionId;
}

/** 从侧栏账户、个人主页快捷入口或 ⌘, 直接定位到某个设置分区 */
export function openSettings(section?: SectionId) {
  window.dispatchEvent(new CustomEvent<OpenSettingsDetail>(OPEN_SETTINGS_EVENT, { detail: { section } }));
}

interface SettingsShellProps {
  connected: boolean;
  /** 与 Composer 共用的引擎设置，避免重复请求和状态不同步 */
  daemon: DaemonSettingsState;
  overview: AccountOverview | null;
  session: CloudSession | null;
  initialSection?: SectionId;
  /** 外部打开请求序号：相同分区重复打开时也会响应 */
  routeNonce?: number;
  onSectionChange?: (section: SectionId) => void;
  onBack?: () => void;
  onRefreshLocal: () => void;
  onManageModels: () => void;
  onLogout: () => void;
  onOpenWeb: () => void;
}

/** Codex 式设置页外壳：个人主页置顶 + 分组导航 + 搜索，右侧渲染当前分区 */
export function SettingsShell(props: SettingsShellProps) {
  const { lang } = useI18n();
  const daemon = props.daemon;
  const { prefs, update } = usePrefs();
  const [active, setActive] = useState<SectionId>(props.initialSection ?? "account");
  const lastNonce = useRef(props.routeNonce ?? 0);
  const [query, setQuery] = useState("");
  const [navOpen, setNavOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const nonce = props.routeNonce ?? 0;
    if (nonce === lastNonce.current) return;
    lastNonce.current = nonce;
    if (props.initialSection && SECTIONS.some((item) => item.id === props.initialSection)) {
      setActive(props.initialSection);
      setQuery("");
      setNavOpen(false);
    }
  }, [props.initialSection, props.routeNonce]);

  const select = useCallback(
    (section: SectionId) => {
      if (!SECTIONS.some((item) => item.id === section)) return;
      setActive(section);
      setQuery("");
      setNavOpen(false);
      props.onSectionChange?.(section);
    },
    [props.onSectionChange]
  );

  useEffect(() => {
    const onOpen = (event: Event) => {
      const section = (event as CustomEvent<OpenSettingsDetail>).detail?.section;
      if (section && SECTIONS.some((item) => item.id === section)) select(section);
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen);
  }, [select]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setNavOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        const target = event.target as HTMLElement | null;
        if (target?.closest("[data-settings-shell]")) {
          event.preventDefault();
          setNavOpen(true);
          window.requestAnimationFrame(() => searchRef.current?.focus());
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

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
      onOpenWeb: props.onOpenWeb,
      onNavigate: (section: string) => select(section as SectionId)
    }),
    [daemon, prefs, update, props.connected, props.overview, props.session, props.onRefreshLocal, props.onManageModels, props.onLogout, props.onOpenWeb, select]
  );

  const keyword = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      SECTIONS.filter((section) => {
        if (!keyword) return true;
        const label = t(`settings.section.${section.id}`).toLowerCase();
        const keywords = t(`settings.search.${section.id}`).toLowerCase();
        return label.includes(keyword) || section.id.toLowerCase().includes(keyword) || keywords.includes(keyword);
      }),
    [keyword, lang]
  );
  // 搜索时仍渲染当前分区，避免输入关键词导致右侧表单突然跳到第一个结果
  const current = SECTIONS.find((section) => section.id === active) ?? SECTIONS[0];
  useLayoutEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [current.id]);

  return (
    <SettingsProvider value={value}>
      <div data-settings-shell className="@container relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-surface">
        {/* 窄屏导航抽屉的遮罩 */}
        {navOpen && (
          <div
            className="absolute inset-0 z-20 bg-black/25 @min-[720px]:hidden"
            onClick={() => setNavOpen(false)}
            aria-hidden="true"
          />
        )}
        <aside
          className={`absolute inset-y-0 left-0 z-30 flex w-[252px] max-w-full shrink-0 flex-col border-r border-line bg-sidebar px-2.5 py-3 transition-transform @min-[720px]:visible @min-[720px]:static @min-[720px]:z-auto @min-[720px]:translate-x-0 ${
            navOpen ? "translate-x-0" : "invisible -translate-x-full"
          }`}
        >
          <div className="mb-2 flex items-center gap-1 px-1">
            {props.onBack && (
              <button
                type="button"
                onClick={props.onBack}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg"
                title={t("settings.back")}
                aria-label={t("settings.back")}
              >
                <ArrowLeft size={15} />
              </button>
            )}
            <div className="flex-1 px-1 text-sm font-semibold text-fg">{t("settings.title")}</div>
            <button
              type="button"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-fg-muted hover:bg-hover @min-[720px]:hidden"
              onClick={() => setNavOpen(false)}
              aria-label={t("common.close")}
            >
              <X size={15} />
            </button>
          </div>
          <div className="relative mb-3 px-1">
            <Search size={13} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fg-faint" />
            <input
              ref={searchRef}
              className="w-full rounded-lg border border-line bg-surface py-1.5 pr-7 pl-7 text-xs text-fg outline-none placeholder:text-fg-faint focus:border-amber-border"
              value={query}
              placeholder={t("settings.search")}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setQuery("");
                  e.currentTarget.blur();
                } else if (e.key === "Enter" && visible[0]) {
                  select(visible[0].id);
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="absolute top-1/2 right-2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-fg-faint hover:text-fg"
                onClick={() => setQuery("")}
                aria-label={t("common.close")}
              >
                <X size={12} />
              </button>
            )}
          </div>
          <nav className="min-h-0 flex-1 overflow-y-auto pb-3" aria-label={t("settings.title")}>
            {GROUPS.map((group) => {
              const items = visible.filter((section) => section.group === group.id);
              if (items.length === 0) return null;
              return (
                <div key={group.id} className="mb-3">
                  <div className="mb-1 px-2 text-[10.5px] font-medium text-fg-faint">{t(group.labelKey)}</div>
                  {items.map((section) => {
                    const Icon = section.icon;
                    const selected = section.id === current.id;
                    return (
                      <button
                        key={section.id}
                        type="button"
                        aria-current={selected ? "page" : undefined}
                        className={`mb-px flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[12.5px] transition-colors ${
                          selected ? "bg-active font-semibold text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                        }`}
                        onClick={() => select(section.id)}
                      >
                        <Icon size={14.5} className={`shrink-0 ${selected ? "text-fg" : "text-fg-faint"}`} />
                        <span className="min-w-0 flex-1 truncate">{t(`settings.section.${section.id}`)}</span>
                        {section.id === "account" && (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-green" title={t("settings.profileHint")} />
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })}
            {visible.length === 0 && (
              <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
                <SearchX size={18} className="text-fg-faint" />
                <div className="text-xs leading-5 text-fg-faint">{t("settings.noResults", { query })}</div>
                <button type="button" className="text-[11.5px] text-fg-muted underline-offset-2 hover:underline" onClick={() => setQuery("")}>
                  {t("settings.clearSearch")}
                </button>
              </div>
            )}
          </nav>
          {props.overview?.device.version && (
            <div className="border-t border-line px-2 pt-2 text-[10.5px] leading-4 text-fg-faint">
              v{props.overview.device.version}
            </div>
          )}
        </aside>

        <div ref={contentRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          {/* 窄屏：当前分区标题 + 打开导航 */}
          <div className="sticky top-0 z-10 flex h-11 items-center gap-2 border-b border-line bg-surface/95 px-4 backdrop-blur @min-[720px]:hidden">
            {props.onBack && !navOpen && (
              <button type="button" onClick={props.onBack} aria-label={t("settings.back")}
                className="flex size-7 shrink-0 items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg">
                <ArrowLeft size={15} />
              </button>
            )}
            <button
              type="button"
              onClick={() => setNavOpen(true)}
              aria-expanded={navOpen}
              className="rounded-md px-2 py-1 text-xs text-fg-muted hover:bg-hover"
            >
              {t("settings.title")}
            </button>
            <span className="min-w-0 truncate text-xs font-medium text-fg">
              / {t(`settings.section.${current.id}`)}
            </span>
          </div>
          <div className="mx-auto w-full max-w-[860px] px-4 py-5 @min-[720px]:px-8 @min-[720px]:py-7">
            {daemon.error && <Note tone="err">{daemon.error}</Note>}
            <current.Component />
          </div>
        </div>
      </div>
    </SettingsProvider>
  );
}
