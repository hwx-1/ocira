import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, Search, SearchX, X } from "lucide-react";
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

/** 弹窗式设置外壳（对齐图三极简去卡片布局）：左侧极简导航栏 + 右侧纯白居中内容区 */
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

  // Escape：优先收起窄屏抽屉；如果不在快捷键录入或危险确认中，关闭整个设置弹窗
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-shortcut-recorder]")) return;
      if (target === searchRef.current && query) return;
      if (navOpen) {
        setNavOpen(false);
        return;
      }
      props.onBack?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen, props.onBack, query]);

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

  const displayName =
    prefs.nickname.trim() ||
    props.session?.user.displayName ||
    props.session?.user.email ||
    props.overview?.device.name ||
    "Ocira";
  const avatarText = displayName.slice(0, 1).toUpperCase();

  return (
    <SettingsProvider value={value}>
      <div
        className="fixed inset-0 z-[90] flex items-center justify-center bg-black/25 p-3 backdrop-blur-[2px] sm:p-5"
        role="dialog"
        aria-modal="true"
        aria-label={t("settings.title")}
        onClick={() => props.onBack?.()}
      >
        <div
          data-settings-shell
          className="@container relative flex h-[min(780px,calc(100vh-24px))] w-[min(1080px,calc(100vw-24px))] overflow-hidden rounded-2xl bg-surface shadow-[0_24px_80px_rgba(0,0,0,0.18)]"
          onClick={(e) => e.stopPropagation()}
        >
          {/* 窄屏导航抽屉的遮罩 */}
          {navOpen && (
            <div
              className="absolute inset-0 z-20 bg-black/20 @min-[720px]:hidden"
              onClick={() => setNavOpen(false)}
              aria-hidden="true"
            />
          )}

          {/* 左侧极简导航栏：依靠浅灰与纯白对比自然分区，去掉多余分割线 */}
          <aside
            className={`absolute inset-y-0 left-0 z-30 flex w-[236px] max-w-full shrink-0 flex-col bg-sidebar px-3 pt-4 pb-3 transition-transform @min-[720px]:visible @min-[720px]:static @min-[720px]:z-auto @min-[720px]:translate-x-0 ${
              navOpen ? "translate-x-0" : "invisible -translate-x-full"
            }`}
          >
            {/* 顶部返回应用按钮（对齐图三） */}
            <div className="mb-3 flex items-center justify-between gap-1">
              {props.onBack ? (
                <button
                  type="button"
                  onClick={props.onBack}
                  className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] font-medium text-fg hover:bg-hover"
                  title={t("settings.back")}
                >
                  <ArrowLeft size={15} className="shrink-0 text-fg-muted" />
                  <span>{t("settings.back")}</span>
                </button>
              ) : (
                <div className="px-2 text-[13px] font-semibold text-fg">{t("settings.title")}</div>
              )}
              <button
                type="button"
                className="flex h-7 w-7 items-center justify-center rounded-lg text-fg-muted hover:bg-hover @min-[720px]:hidden"
                onClick={() => setNavOpen(false)}
                aria-label={t("common.close")}
              >
                <X size={15} />
              </button>
            </div>

            {/* 胶囊搜索框 */}
            <div className="relative mb-4">
              <Search size={13} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fg-faint" />
              <input
                ref={searchRef}
                className="w-full rounded-full border border-line bg-surface py-1.5 pr-7 pl-8 text-xs text-fg outline-none placeholder:text-fg-faint focus:border-line-strong"
                value={query}
                placeholder={t("settings.search")}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    if (query) {
                      e.stopPropagation();
                      setQuery("");
                    } else {
                      e.currentTarget.blur();
                    }
                  } else if (e.key === "Enter" && visible[0]) {
                    select(visible[0].id);
                  }
                }}
              />
              {query && (
                <button
                  type="button"
                  className="absolute top-1/2 right-2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-fg-faint hover:text-fg"
                  onClick={() => setQuery("")}
                  aria-label={t("common.close")}
                >
                  <X size={12} />
                </button>
              )}
            </div>

            {/* 顶部个人资料快捷入口（对齐图三） */}
            {!keyword && (
              <div className="mb-4">
                <div className="mb-1 px-2 text-[11px] font-medium text-fg-faint">{t("settings.profileGroup")}</div>
                <button
                  type="button"
                  onClick={() => select("account")}
                  className={`flex h-9 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] transition-colors ${
                    current.id === "account" ? "bg-active font-medium text-fg" : "text-fg hover:bg-hover"
                  }`}
                >
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent text-[11px] font-semibold text-accent-contrast">
                    {avatarText}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{displayName}</span>
                  <ArrowUpRight size={13} className="shrink-0 text-fg-faint" />
                </button>
              </div>
            )}

            <nav className="min-h-0 flex-1 overflow-y-auto pb-2" aria-label={t("settings.title")}>
              {GROUPS.map((group) => {
                const items = visible.filter((section) => section.group === group.id);
                if (items.length === 0) return null;
                return (
                  <div key={group.id} className="mb-4">
                    <div className="mb-1 px-2 text-[11px] font-medium text-fg-faint">{t(group.labelKey)}</div>
                    {items.map((section) => {
                      const Icon = section.icon;
                      const selected = section.id === current.id;
                      return (
                        <button
                          key={section.id}
                          type="button"
                          aria-current={selected ? "page" : undefined}
                          className={`mb-0.5 flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] transition-colors ${
                            selected ? "bg-active font-medium text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                          }`}
                          onClick={() => select(section.id)}
                        >
                          <Icon size={15} className={`shrink-0 ${selected ? "text-fg" : "text-fg-faint"}`} />
                          <span className="min-w-0 flex-1 truncate">{t(`settings.section.${section.id}`)}</span>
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
              <div className="px-2 pt-2 text-[11px] leading-4 text-fg-faint">
                v{props.overview.device.version}
              </div>
            )}
          </aside>

          {/* 右侧纯白内容区 */}
          <div ref={contentRef} className="relative min-h-0 min-w-0 flex-1 overflow-y-auto bg-surface">
            {/* 窄屏：当前分区标题 + 打开导航 */}
            <div className="sticky top-0 z-10 flex h-11 items-center gap-2 bg-surface/95 px-4 backdrop-blur @min-[720px]:hidden">
              {props.onBack && !navOpen && (
                <button
                  type="button"
                  onClick={props.onBack}
                  aria-label={t("settings.back")}
                  className="flex size-7 shrink-0 items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg"
                >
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

            <div className="mx-auto w-full max-w-[660px] px-6 py-7 @min-[720px]:px-10 @min-[720px]:py-10">
              {daemon.error && <Note tone="err">{daemon.error}</Note>}
              <current.Component />
            </div>
          </div>

          {/* 桌面端右上角固定关闭键（不随右侧内容滚动） */}
          {props.onBack && (
            <button
              type="button"
              onClick={props.onBack}
              aria-label={t("common.close")}
              title={t("common.close")}
              className="hidden @min-[720px]:flex absolute top-4 right-4 z-20 h-8 w-8 items-center justify-center rounded-full text-fg-faint transition-colors hover:bg-hover hover:text-fg"
            >
              <X size={16} />
            </button>
          )}
        </div>
      </div>
    </SettingsProvider>
  );
}
