import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Camera,
  Clock,
  Globe,
  Home,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Send,
  Settings2,
  ShieldAlert,
  Square,
  Star,
  X
} from "lucide-react";
import { invoke, isTauri as detectTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { DEFAULT_ENGINE_SETTINGS, type EngineSettings } from "@myagent/protocol-sdk";
import {
  dispatchBrowserAnnotation,
  formatDisplayUrl,
  getBrowserSettingsSnapshot,
  isBrowserAddressAllowed,
  loadBrowserBookmarks,
  loadBrowserHistory,
  recordBrowserDownload,
  recordBrowserVisit,
  removeBrowserBookmark,
  removeBrowserHistoryEntry,
  resolveBrowserAddress,
  subscribeBrowserBookmarks,
  subscribeBrowserHistory,
  syncBrowserSettingsSnapshot,
  toggleBrowserBookmark,
  type BrowserBookmark,
  type BrowserHistoryEntry
} from "../../lib/browser";
import { daemonRpc } from "../../lib/daemon-rpc";
import { openExternal } from "../../lib/cloud-client";
import { t, useI18n } from "../../lib/i18n";
import { relativeTime } from "../../lib/workspace-types";
import { openSettings } from "../settings/settings-open-event";

/**
 * 内置浏览器 pane（对齐 Codex 内置浏览器能力）：
 * - Tauri 壳内：主窗口子 webview，位置尺寸跟随布局，标签/浮层遮挡自动隐藏；
 * - 地址栏支持「显示完整 URL」偏好（关闭时仅展示简洁域名，聚焦时编辑完整地址）；
 * - 自动记录浏览历史与下载记录，支持书签收藏与外部书签导入展示；
 * - 内置「批注」功能：按「批注截图」策略（始终包含 / 每次询问 / 不包含）把页面批注与截图发送到任务输入框。
 */

const isTauri =
  typeof window !== "undefined" &&
  (detectTauri() || "__TAURI_INTERNALS__" in window);

type BrowserOptions = EngineSettings["browser"];

const DEFAULT_OPTIONS: BrowserOptions = DEFAULT_ENGINE_SETTINGS.browser;
const DEFAULT_URL = "https://www.bing.com";

const QUICK_LINKS = [
  { label: "localhost:3000", url: "http://localhost:3000" },
  { label: "localhost:5173", url: "http://localhost:5173" },
  { label: "localhost:1420", url: "http://localhost:1420" }
];

interface BrowserEventPayload {
  label: string;
  event: {
    type: "loadStarted" | "loadFinished" | "blocked" | "downloadBlocked" | "downloadFinished";
    url?: string;
    path?: string | null;
    success?: boolean;
  };
}

export interface BrowserNavigationRequest {
  id: number;
  url: string;
}

interface BrowserPaneProps {
  paneId: string;
  url?: string;
  navigationRequest?: BrowserNavigationRequest;
  /** 所属标签和整个工作区是否可见：不可见时必须隐藏原生子 webview */
  visible: boolean;
}

export function BrowserPane({ paneId, url, navigationRequest, visible }: BrowserPaneProps) {
  useI18n();
  const label = `browser-${paneId}`;
  const hostRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const openedRef = useRef(false);
  const visibleRef = useRef(visible);
  const boundsFrameRef = useRef<number | null>(null);
  const queuedBounds = useRef<Promise<unknown>>(Promise.resolve());
  const handledRequest = useRef<number | null>(null);
  /** 串行化 close/open：React StrictMode 重挂载时，过期的 close 不能关掉新实例 */
  const lifecycleRef = useRef<Promise<void>>(Promise.resolve());
  const browserGenerationRef = useRef(0);
  const currentRef = useRef(resolveBrowserAddress(url ?? "") ?? "");
  const [address, setAddress] = useState(currentRef.current);
  const [addressFocused, setAddressFocused] = useState(false);
  const [current, setCurrent] = useState(currentRef.current);
  const [options, setOptions] = useState<BrowserOptions>(getBrowserSettingsSnapshot);
  const [requested, setRequested] = useState(false);
  const [previewHistory, setPreviewHistory] = useState<{ entries: string[]; index: number }>(() => ({
    entries: currentRef.current ? [currentRef.current] : [],
    index: currentRef.current ? 0 : -1
  }));
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [openKey, setOpenKey] = useState(0);
  const [nativeReady, setNativeReady] = useState(false);
  const [bookmarks, setBookmarks] = useState<BrowserBookmark[]>(() => loadBrowserBookmarks());
  const [historyItems, setHistoryItems] = useState<BrowserHistoryEntry[]>(() => loadBrowserHistory());
  const [historyOpen, setHistoryOpen] = useState(false);
  const [annotateOpen, setAnnotateOpen] = useState(false);
  const [annotateText, setAnnotateText] = useState("");
  const [annotateIncludeShot, setAnnotateIncludeShot] = useState(true);
  const [annotateBusy, setAnnotateBusy] = useState(false);

  // 同一标签的分屏会同时可见；focused 只决定键盘归属，不能隐藏另一个分屏的网页。
  visibleRef.current = visible;

  useEffect(() => {
    const syncBm = () => setBookmarks(loadBrowserBookmarks());
    const syncHist = () => setHistoryItems(loadBrowserHistory());
    const unsubBm = subscribeBrowserBookmarks(syncBm);
    const unsubHist = subscribeBrowserHistory(syncHist);
    return () => {
      unsubBm();
      unsubHist();
    };
  }, []);

  // 读取引擎里的浏览器设置（默认策略立即可用，不阻塞内置浏览器启动）
  useEffect(() => {
    let cancelled = false;
    void daemonRpc
      .request<{ settings?: EngineSettings }>("settings.get", {})
      .then((res) => {
        if (!cancelled && res?.settings?.browser) {
          const next = { ...DEFAULT_OPTIONS, ...res.settings.browser };
          setOptions(next);
          syncBrowserSettingsSnapshot(next);
        }
      })
      .catch(() => undefined);
    const onSettingsChanged = (event: Event) => {
      const settings = (event as CustomEvent<EngineSettings>).detail;
      if (settings?.browser) {
        const next = { ...DEFAULT_OPTIONS, ...settings.browser };
        setOptions(next);
        syncBrowserSettingsSnapshot(next);
      }
    };
    window.addEventListener("myagent:settings-changed", onSettingsChanged);
    return () => {
      cancelled = true;
      window.removeEventListener("myagent:settings-changed", onSettingsChanged);
    };
  }, []);

  const syncBounds = useCallback(() => {
    if (!isTauri || !openedRef.current) return;
    if (boundsFrameRef.current !== null) cancelAnimationFrame(boundsFrameRef.current);
    boundsFrameRef.current = requestAnimationFrame(() => {
      boundsFrameRef.current = null;
      const generation = browserGenerationRef.current;
      // Each operation reads the latest layout when it runs; a stale resize never re-shows a hidden pane.
      queuedBounds.current = queuedBounds.current.catch(() => undefined).then(() => {
        if (generation !== browserGenerationRef.current || !openedRef.current) return;
        const rect = hostRef.current?.getBoundingClientRect();
        if (!visibleRef.current || !rect || rect.width < 2 || rect.height < 2) {
          return invoke("browser_set_visible", { label, visible: false });
        }
        return invoke("browser_set_bounds", {
          label,
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height
        });
      }).catch(() => undefined);
    });
  }, [label]);

  // 页面加载 / 拦截 / 下载事件：地址栏跟随站内跳转，自动记录访问与下载历史
  useEffect(() => {
    if (!isTauri) return;
    let unlisten: UnlistenFn | null = null;
    let cancelled = false;
    void listen<BrowserEventPayload>("browser-event", (message) => {
      if (cancelled || message.payload?.label !== label) return;
      const event = message.payload.event;
      if (!event) return;
      const eventUrl = resolveBrowserAddress(event.url ?? "");
      if (event.type === "loadStarted") {
        setLoading(true);
        setError(null);
        if (eventUrl) {
          currentRef.current = eventUrl;
          setCurrent(eventUrl);
          if (document.activeElement !== addressRef.current) setAddress(eventUrl);
        }
      } else if (event.type === "loadFinished") {
        setLoading(false);
        if (eventUrl) {
          currentRef.current = eventUrl;
          setCurrent(eventUrl);
          recordBrowserVisit(eventUrl);
          if (document.activeElement !== addressRef.current) setAddress(eventUrl);
        }
      } else if (event.type === "blocked") {
        setLoading(false);
        setError(`已按浏览器安全策略拦截：${event.url ?? "目标地址"}`);
      } else if (event.type === "downloadBlocked") {
        setNotice("下载已被安全策略拦截；可在「设置 → 浏览器」中允许下载。");
      } else if (event.type === "downloadFinished") {
        recordBrowserDownload({
          url: event.url ?? currentRef.current,
          path: event.path ?? null,
          success: Boolean(event.success)
        });
        setNotice(
          event.success
            ? `下载完成：${event.path ?? event.url ?? "文件"}`
            : `下载失败：${event.url ?? "文件"}`
        );
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [label]);

  // 打开 / 安全策略变化时重建子 webview。current 不进依赖：地址变化走 navigate，避免丢页面状态。
  const browserEnabled = options.enabled !== false;
  const currentAllowed = !current || isBrowserAddressAllowed(current, options);
  const nativeEnabled = browserEnabled && currentAllowed;
  useEffect(() => {
    if (visible && current && nativeEnabled) setRequested(true);
  }, [visible, current, nativeEnabled]);
  const optionsKey = JSON.stringify({
    enabled: browserEnabled,
    allowDownloads: options.allowDownloads,
    allowPopups: options.allowPopups,
    enableJavaScript: options.enableJavaScript,
    allowedDomains: options.allowedDomains,
    blockedDomains: options.blockedDomains,
    downloadDir: options.downloadDir
  });
  useEffect(() => {
    if (!isTauri) return;
    if (!nativeEnabled || !requested) {
      openedRef.current = false;
      setNativeReady(false);
      setLoading(false);
      lifecycleRef.current = lifecycleRef.current
        .catch(() => undefined)
        .then(async () => {
          await invoke("browser_close", { label }).catch(() => undefined);
        });
      return;
    }
    const el = hostRef.current;
    if (!el) return;
    let cancelled = false;
    openedRef.current = false;
    setNativeReady(false);
    setError(null);

    const generation = ++browserGenerationRef.current;
    const previous = lifecycleRef.current;
    const operation = previous
      .catch(() => undefined)
      .then(() => invoke("browser_close", { label }).catch(() => undefined))
      .then(() => {
        if (cancelled || generation !== browserGenerationRef.current) return;
        setLoading(true);
        // Start hidden so opening a new page cannot cover popovers during native creation.
        return invoke("browser_open", {
          label,
          url: currentRef.current,
          x: -10_000,
          y: -10_000,
          width: 1,
          height: 1,
          options
        });
      })
      .then(() => {
        if (cancelled || generation !== browserGenerationRef.current) return;
        openedRef.current = true;
        setNativeReady(true);
        syncBounds();
      })
      .catch((err) => {
        if (!cancelled && generation === browserGenerationRef.current) {
          setLoading(false);
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    lifecycleRef.current = operation.then(() => undefined);

    return () => {
      cancelled = true;
      openedRef.current = false;
      if (generation === browserGenerationRef.current) browserGenerationRef.current++;
      if (boundsFrameRef.current !== null) {
        cancelAnimationFrame(boundsFrameRef.current);
        boundsFrameRef.current = null;
      }
      lifecycleRef.current = lifecycleRef.current
        .catch(() => undefined)
        .then(async () => {
          await invoke("browser_close", { label }).catch(() => undefined);
        });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [label, nativeEnabled, requested, optionsKey, openKey, syncBounds]);

  // 布局变化（含内联历史/批注条展开收起）：尺寸 / 位置自动跟随
  useEffect(() => {
    if (!isTauri) return;
    const el = hostRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => syncBounds());
    observer.observe(el);
    window.addEventListener("resize", syncBounds);
    document.addEventListener("scroll", syncBounds, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", syncBounds);
      document.removeEventListener("scroll", syncBounds, true);
    };
  }, [syncBounds]);

  // Do not auto-focus the native page when the user switches tools or dismisses an overlay.
  useEffect(() => {
    syncBounds();
  }, [visible, syncBounds, nativeReady]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  const showPreview = useCallback((next: string) => {
    currentRef.current = next;
    setCurrent(next);
    setAddress(next);
    setLoading(true);
    setReloadKey((key) => key + 1);
  }, []);

  const navigate = useCallback((raw: string, allowSearch = false) => {
    if (!browserEnabled) return false;
    const next = resolveBrowserAddress(raw, allowSearch ? options.searchEngine : undefined);
    if (!next) {
      if (raw.trim()) setError("请输入有效的 HTTP 或 HTTPS 网址。");
      return false;
    }
    if (!isBrowserAddressAllowed(next, options)) {
      setError(`已按浏览器安全策略拦截：${formatDisplayUrl(next, false)}`);
      return false;
    }
    setError(null);
    setNotice(null);
    setHistoryOpen(false);
    setAnnotateOpen(false);
    if (!isTauri) {
      setPreviewHistory((history) => history.entries[history.index] === next
        ? history
        : { entries: [...history.entries.slice(0, history.index + 1), next], index: history.index + 1 });
      showPreview(next);
      return true;
    }
    setAddress(next);
    if (!openedRef.current) {
      currentRef.current = next;
      setCurrent(next);
      setOpenKey((key) => key + 1);
      return true;
    }
    setLoading(true);
    const generation = browserGenerationRef.current;
    void invoke("browser_navigate", { label, url: next, options }).catch((err) => {
      if (generation !== browserGenerationRef.current) return;
      setLoading(false);
      setError(err instanceof Error ? err.message : String(err));
    });
    return true;
  }, [browserEnabled, label, options, showPreview]);

  useEffect(() => {
    if (!visible || !navigationRequest || navigationRequest.id === handledRequest.current) return;
    // Requests are scoped to this pane, even if an out-of-dock split browser is mounted.
    handledRequest.current = navigationRequest.id;
    navigate(navigationRequest.url);
  }, [navigate, navigationRequest, visible]);

  const reload = useCallback(() => {
    if (!nativeEnabled || !currentRef.current) return;
    setError(null);
    if (!isTauri) {
      showPreview(currentRef.current);
    } else if (!openedRef.current) {
      setOpenKey((key) => key + 1);
    } else {
      setLoading(true);
      void invoke("browser_reload", { label }).catch((err) => {
        setLoading(false);
        setError(err instanceof Error ? err.message : String(err));
      });
    }
  }, [label, nativeEnabled, showPreview]);

  const history = useCallback((direction: "back" | "forward" | "stop") => {
    if (!isTauri) {
      if (direction === "stop") return;
      const index = previewHistory.index + (direction === "back" ? -1 : 1);
      const next = previewHistory.entries[index];
      if (!next || !isBrowserAddressAllowed(next, options)) return;
      setError(null);
      setPreviewHistory({ ...previewHistory, index });
      showPreview(next);
      return;
    }
    if (!openedRef.current) return;
    void invoke("browser_history", { label, direction }).then(() => {
      if (direction === "stop") setLoading(false);
    }).catch((err) => {
      if (direction === "stop") setLoading(false);
      setError(err instanceof Error ? err.message : String(err));
    });
  }, [label, options, previewHistory, showPreview]);

  const currentBookmarked = useMemo(
    () => bookmarks.some((item) => item.url === current),
    [bookmarks, current]
  );

  const sendAnnotation = async () => {
    const note = annotateText.trim();
    if (!note || annotateBusy || !nativeEnabled || !currentRef.current) return;
    const url = currentRef.current;
    setAnnotateBusy(true);
    try {
      const mode = options.annotationScreenshot ?? "always";
      const wantShot = mode === "always" || (mode === "ask" && annotateIncludeShot);
      let screenshotDataUrl: string | undefined;
      if (wantShot) {
        try {
          const shot = await daemonRpc.request<{ dataUrl?: string }>("computer.testScreenshot", {});
          if (shot?.dataUrl) screenshotDataUrl = shot.dataUrl;
        } catch {
          // 截图权限未开启或非桌面环境时静默降级为纯文本批注
        }
      }
      dispatchBrowserAnnotation({
        url,
        note,
        screenshotDataUrl
      });
      setAnnotateText("");
      setAnnotateOpen(false);
      setNotice(t("browser.annotateSent"));
    } finally {
      setAnnotateBusy(false);
    }
  };

  const canBack = isTauri
    ? nativeReady && nativeEnabled
    : nativeEnabled && previewHistory.index > 0 && isBrowserAddressAllowed(previewHistory.entries[previewHistory.index - 1], options);
  const canForward = isTauri
    ? nativeReady && nativeEnabled
    : nativeEnabled && previewHistory.index + 1 < previewHistory.entries.length &&
      isBrowserAddressAllowed(previewHistory.entries[previewHistory.index + 1], options);
  const canStop = isTauri && nativeReady && loading;
  const toolbarButton = "oc-button oc-button--icon oc-button--compact h-6 min-h-6 w-6 shrink-0";
  const displayAddress = addressFocused
    ? address
    : formatDisplayUrl(current, options.showFullUrl ?? false);

  useLayoutEffect(() => {
    if (addressFocused) addressRef.current?.select();
  }, [addressFocused]);

  const iframeSandbox = [
    options?.enableJavaScript !== false ? "allow-scripts" : "",
    "allow-same-origin",
    "allow-forms",
    options?.allowPopups ? "allow-popups" : "",
    options?.allowDownloads ? "allow-downloads" : ""
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className="flex h-full w-full min-h-0 flex-col bg-surface"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "l" && browserEnabled) {
          event.preventDefault();
          addressRef.current?.focus();
          addressRef.current?.select();
        }
      }}
    >
      <div role="toolbar" aria-label="浏览器导航" className="flex h-10 shrink-0 items-center gap-0.5 px-2">
        <button
          type="button"
          className={toolbarButton}
          title="后退"
          disabled={!canBack}
          onClick={() => history("back")}
        >
          <ArrowLeft size={13} />
        </button>
        <button
          type="button"
          className={toolbarButton}
          title="前进"
          disabled={!canForward}
          onClick={() => history("forward")}
        >
          <ArrowRight size={13} />
        </button>
        <button
          type="button"
          className={toolbarButton}
          title={canStop ? "停止加载" : t("common.refresh")}
          disabled={!current || !nativeEnabled || (isTauri && loading && !nativeReady)}
          onClick={() => (canStop ? history("stop") : reload())}
        >
          {canStop ? <Square size={11} /> : <RefreshCw size={13} />}
        </button>
        <button
          type="button"
          className={toolbarButton}
          disabled={!browserEnabled}
          title={t("browser.homepage")}
          onClick={() => navigate(options.homepage || DEFAULT_URL)}
        >
          <Home size={13} />
        </button>

        <form
          className="oc-field mx-1 flex min-w-0 flex-1 items-center gap-1 rounded-full px-2 py-0.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (navigate(address, true)) addressRef.current?.blur();
          }}
        >
          {error && <ShieldAlert aria-hidden="true" size={11} className="shrink-0 text-red" />}
          <input
            ref={addressRef}
            className="oc-field-inner min-w-0 flex-1 text-xs"
            value={displayAddress}
            placeholder="搜索或输入网址"
            aria-label="搜索或输入网址"
            autoCapitalize="off"
            autoComplete="off"
            disabled={!browserEnabled}
            spellCheck={false}
            onChange={(event) => setAddress(event.target.value)}
            onFocus={() => {
              setAddress(currentRef.current);
              setAddressFocused(true);
            }}
            onBlur={() => setAddressFocused(false)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setAddress(currentRef.current);
                event.currentTarget.blur();
              }
            }}
          />
          <button
            type="button"
            className={`${toolbarButton} ${currentBookmarked ? "text-amber" : ""}`}
            aria-pressed={currentBookmarked}
            title={currentBookmarked ? t("browser.bookmarkRemove") : t("browser.bookmarkAdd")}
            onClick={() => toggleBrowserBookmark(currentRef.current)}
            disabled={!current || !nativeEnabled}
          >
            <Star size={12} fill={currentBookmarked ? "currentColor" : "none"} />
          </button>
        </form>

        {/* Codex 风格批注入口 */}
        <button
          type="button"
          className={`${toolbarButton} ${annotateOpen ? "bg-active text-fg" : ""}`}
          title={t("browser.annotate")}
          disabled={!current || !nativeEnabled}
          aria-expanded={annotateOpen}
          onClick={() => {
            setHistoryOpen(false);
            setAnnotateOpen((v) => !v);
          }}
        >
          <MessageSquarePlus size={13} />
        </button>

        {/* 浏览历史快捷入口 */}
        <button
          type="button"
          className={`${toolbarButton} ${historyOpen ? "bg-active text-fg" : ""}`}
          title={t("browser.history")}
          aria-expanded={historyOpen}
          onClick={() => {
            setAnnotateOpen(false);
            setHistoryOpen((v) => !v);
          }}
        >
          <Clock size={13} />
        </button>

        <button
          type="button"
          className={toolbarButton}
          title="在系统浏览器中打开"
          disabled={!current || !nativeEnabled}
          onClick={() => {
            const address = resolveBrowserAddress(currentRef.current);
            if (address && isBrowserAddressAllowed(address, options)) {
              void openExternal(address).catch((err) => setError(String(err)));
            }
          }}
        >
          <ArrowUpRight size={13} />
        </button>

        <button
          type="button"
          className={toolbarButton}
          title={t("browser.openSettings")}
          onClick={() => openSettings("browser")}
        >
          <Settings2 size={13} />
        </button>
      </div>

      {/* 快捷书签栏：本地开发地址 + 收藏/导入的书签 */}
      <div className="flex h-7 shrink-0 items-center gap-1 overflow-x-auto px-2 no-scrollbar">
        {QUICK_LINKS.map((item) => (
          <button
            key={item.url}
            type="button"
            className={`oc-button oc-button--compact shrink-0 px-2 py-0.5 text-[11px] ${
              current === resolveBrowserAddress(item.url)
                ? "bg-active font-medium text-fg"
                : "text-fg-muted hover:bg-hover hover:text-fg"
            }`}
            onClick={() => navigate(item.url)}
            disabled={!browserEnabled}
          >
            {item.label}
          </button>
        ))}
        {bookmarks.slice(0, 12).map((bm) => (
          <span
            key={bm.id}
            className={`group inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition-colors ${
              current === bm.url ? "bg-active font-medium text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
            }`}
          >
            <button
              type="button"
              className="oc-button oc-button--compact max-w-[140px] justify-start truncate"
              title={bm.url}
              disabled={!browserEnabled}
              onClick={() => navigate(bm.url)}
            >
              {bm.title}
            </button>
            <button
              type="button"
              className="oc-button oc-button--icon oc-button--compact h-5 w-5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
              title={t("browser.bookmarkRemove")}
              onClick={() => removeBrowserBookmark(bm.id)}
            >
              <X size={10} />
            </button>
          </span>
        ))}
      </div>

      {/* 内联批注条（置于原生 webview 上方，ResizeObserver 自动收缩 webview，无层级遮挡问题） */}
      {annotateOpen && nativeEnabled && (
        <div className="shrink-0 bg-subtle/60 px-3 py-2.5">
          <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-fg-muted">
            <span className="truncate font-medium text-fg">
              {t("browser.annotate")} · {formatDisplayUrl(current, options.showFullUrl ?? false)}
            </span>
            <button
              type="button"
              className="oc-button oc-button--icon oc-button--compact h-6 w-6"
              onClick={() => setAnnotateOpen(false)}
              aria-label={t("common.close")}
            >
              <X size={12} />
            </button>
          </div>
          <div className="flex items-end gap-2">
            <textarea
              rows={2}
              autoFocus
              value={annotateText}
              onChange={(e) => setAnnotateText(e.target.value)}
              placeholder={t("browser.annotatePlaceholder")}
              className="oc-field min-h-[44px] min-w-0 flex-1 resize-none px-2.5 py-1.5 text-xs"
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void sendAnnotation();
                } else if (e.key === "Escape") {
                  setAnnotateOpen(false);
                }
              }}
            />
            <button
              type="button"
              disabled={!annotateText.trim() || annotateBusy}
              onClick={() => void sendAnnotation()}
              className="oc-button oc-button--primary h-8 shrink-0 gap-1.5 px-3 text-xs"
            >
              {annotateBusy ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
              <span>{t("browser.annotateSend")}</span>
            </button>
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[11px] text-fg-faint">
            {options.annotationScreenshot === "ask" ? (
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-fg-muted">
                <input
                  type="checkbox"
                  checked={annotateIncludeShot}
                  onChange={(e) => setAnnotateIncludeShot(e.target.checked)}
                />
                <Camera size={11} />
                <span>{t("browser.annotateIncludeShot")}</span>
              </label>
            ) : (
              <span className="inline-flex items-center gap-1">
                <Camera size={11} />
                <span>
                  {t("browser.annotationScreenshot")}：{t(`browser.annotation.${options.annotationScreenshot ?? "always"}`)}
                </span>
              </span>
            )}
            <button
              type="button"
              className="text-fg-faint hover:text-fg"
              onClick={() => openSettings("browser")}
            >
              {t("browser.openSettings")}
            </button>
          </div>
        </div>
      )}

      {/* 内联历史记录抽屉（同样位于 webview 上方，自动收缩 webview，原生壳内完整可见） */}
      {historyOpen && (
        <div className="max-h-[220px] shrink-0 overflow-y-auto bg-subtle/50 px-3 py-2">
          <div className="mb-1.5 flex items-center justify-between text-[11px]">
            <span className="font-medium text-fg-muted">{t("browser.history")}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="text-fg-faint hover:text-fg"
                onClick={() => {
                  setHistoryOpen(false);
                  openSettings("browser");
                }}
              >
                {t("browser.historyManage")}
              </button>
              <button
                type="button"
                className="oc-button oc-button--icon oc-button--compact h-6 w-6"
                onClick={() => setHistoryOpen(false)}
                aria-label={t("common.close")}
              >
                <X size={12} />
              </button>
            </div>
          </div>
          {historyItems.length === 0 ? (
            <div className="py-3 text-center text-xs text-fg-faint">{t("browser.historyEmpty")}</div>
          ) : (
            <div className="flex flex-col">
              {historyItems.slice(0, 20).map((item) => (
                <div key={item.id} className="group flex items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-hover">
                  <button
                    type="button"
                    className="oc-button oc-button--compact block min-w-0 flex-1 text-left"
                    title={item.url}
                    onClick={() => navigate(item.url)}
                  >
                    <span className="block truncate text-fg">{item.title}</span>
                    <span className="block truncate text-[10.5px] text-fg-faint">{item.url}</span>
                  </button>
                  <span className="shrink-0 text-[10.5px] text-fg-faint tabular-nums">{relativeTime(item.visitedAt)}</span>
                  <button
                    type="button"
                    className="oc-button oc-button--icon oc-button--danger oc-button--compact h-6 w-6 shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                    title={t("common.delete")}
                    onClick={() => removeBrowserHistoryEntry(item.id)}
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {error && (
        <div role="alert" className="flex shrink-0 items-start gap-2 bg-red-bg px-3 py-1.5 text-[11px] leading-4 text-red">
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button type="button" className="shrink-0 underline" onClick={() => setError(null)}>
            关闭
          </button>
        </div>
      )}
      {loading && <div className="h-0.5 shrink-0 animate-pulse bg-amber" />}

      <div className="relative min-h-0 flex-1">
        {/* 子 webview 覆盖在这个区域上（壳内）；预览模式用 iframe */}
        <div ref={hostRef} className="h-full w-full" />
        {!browserEnabled && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-surface px-6 text-center">
            <Globe size={28} className="text-fg-faint" />
            <div className="text-sm font-medium text-fg">{t("browser.disabledTitle")}</div>
            <div className="max-w-xs text-xs text-fg-muted">{t("browser.disabledDesc")}</div>
            <button
              type="button"
              onClick={() => openSettings("browser")}
              className="oc-button oc-button--subtle gap-1.5 px-3.5 py-1.5 text-xs"
            >
              <Settings2 size={13} />
              {t("browser.openSettings")}
            </button>
          </div>
        )}
        {browserEnabled && !current && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
            <div className="grid h-11 w-11 place-items-center text-fg-muted">
              <Globe size={22} />
            </div>
            <p className="text-sm font-medium text-fg">在工作区内浏览</p>
            <p className="max-w-[240px] text-xs leading-5 text-fg-muted">从地址栏打开网页，或使用上方的快捷方式预览本地项目。</p>
            <button
              type="button"
              onClick={() => addressRef.current?.focus()}
              className="oc-button oc-button--subtle px-3 py-1.5 text-xs"
            >
              输入网址
            </button>
          </div>
        )}
        {browserEnabled && current && !currentAllowed && (
          <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
            <ShieldAlert size={24} className="text-fg-muted" />
            <p className="text-sm font-medium text-fg">安全策略不允许打开此网页</p>
            <p className="text-xs text-fg-muted">请在地址栏输入其他网址，或在设置中检查域名规则。</p>
          </div>
        )}
        {nativeEnabled && current && !isTauri && (
          <iframe
            key={`${current}-${reloadKey}`}
            className="absolute inset-0 h-full w-full border-0 bg-white"
            src={current}
            title="browser-preview"
            sandbox={iframeSandbox}
            onLoad={() => {
              setLoading(false);
              if (currentRef.current === current) recordBrowserVisit(current);
            }}
            onError={() => {
              setLoading(false);
              setError("页面加载失败；部分站点禁止 iframe 嵌入，请使用桌面端安装包。");
            }}
          />
        )}
        {nativeEnabled && current && isTauri && !nativeReady && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
            {error ? <ShieldAlert size={22} className="text-fg-muted" /> : <Loader2 size={18} className="animate-spin text-fg-muted" />}
            <p className="text-xs text-fg-muted">{error ? "无法启动内置浏览器" : "正在启动内置浏览器…"}</p>
            {error && (
              <button type="button" onClick={reload} className="oc-button oc-button--subtle px-3 py-1.5 text-xs">
                重试
              </button>
            )}
          </div>
        )}
      </div>

      <div className="flex h-6 shrink-0 items-center gap-2 bg-subtle/50 px-2.5 text-[10px] text-fg-faint">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${error || !currentAllowed ? "bg-red" : loading ? "bg-amber" : nativeEnabled && current ? "bg-green" : "bg-line-strong"}`} />
        <span role="status" className="min-w-0 flex-1 truncate" title={notice ?? current}>
          {notice ?? (loading ? "正在加载…" : current ? formatDisplayUrl(current, options.showFullUrl ?? false) : "未打开网页")}
        </span>
        {!isTauri && <span className="shrink-0" title="网页预览可能受站点的嵌入限制；完整浏览请使用桌面端。">{t("browser.previewNote")}</span>}
      </div>
    </div>
  );
}
