import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Globe,
  Home,
  RefreshCw,
  Settings2,
  ShieldAlert,
  Square
} from "lucide-react";
import { invoke, isTauri as detectTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { BrowserSearchEngine, EngineSettings } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import { openExternal } from "../../lib/cloud-client";
import { t } from "../../lib/i18n";
import { openSettings } from "../settings/SettingsShell";

/**
 * 内置浏览器 pane：
 * - Tauri 壳内：在主窗口里开一个子 webview，位置尺寸跟随布局，标签/页面隐藏或浮层打开时自动隐藏；
 *   域名黑白名单 / JS / 下载 / 弹窗开关由 Rust 侧按设置页「浏览器」强制执行。
 * - 浏览器预览：退化为 iframe（很多站点用 X-Frame-Options 禁止嵌入，会显示空白）。
 */

const isTauri =
  typeof window !== "undefined" &&
  (detectTauri() || "__TAURI_INTERNALS__" in window);

type BrowserOptions = EngineSettings["browser"];

const DEFAULT_OPTIONS: BrowserOptions = {
  enabled: true,
  homepage: "https://www.bing.com",
  searchEngine: "bing",
  downloadDir: "",
  allowDownloads: false,
  allowPopups: false,
  enableJavaScript: true,
  allowedDomains: [],
  blockedDomains: []
};

const DEFAULT_URL = "https://www.bing.com";

const SEARCH_URLS: Record<BrowserSearchEngine, (q: string) => string> = {
  bing: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}`,
  google: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`,
  duckduckgo: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}`,
  baidu: (q) => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}`
};

const QUICK_LINKS = [
  { label: "localhost:3000", url: "http://localhost:3000" },
  { label: "localhost:5173", url: "http://localhost:5173" },
  { label: "localhost:1420", url: "http://localhost:1420" },
  { label: "Bing", url: "https://www.bing.com" }
];

function normalizeUrl(raw: string, searchEngine: BrowserSearchEngine = "bing"): string {
  const value = raw.trim();
  if (!value) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  const isLocal =
    /^localhost(?::\d+)?(?:[/?#]|$)/i.test(value) ||
    /^(?:127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:[/?#]|$)/.test(value) ||
    /^[\w-]+\.local(?::\d+)?(?:[/?#]|$)/i.test(value);
  if (isLocal) return `http://${value}`;
  const looksLikeHost =
    /^(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:[/?#]|$)/.test(value) ||
    /^[\w-]+(?:\.[\w-]+)+(?::\d+)?(?:[/?#]|$)/i.test(value);
  if (looksLikeHost) return `https://${value}`;
  return (SEARCH_URLS[searchEngine] ?? SEARCH_URLS.bing)(value);
}

interface BrowserEventPayload {
  label: string;
  event: {
    type: "loadStarted" | "loadFinished" | "blocked" | "downloadBlocked" | "downloadFinished";
    url?: string;
    path?: string | null;
    success?: boolean;
  };
}

interface BrowserPaneProps {
  paneId: string;
  url?: string;
  /** 所属标签和整个工作区是否可见：不可见时必须隐藏原生子 webview */
  visible: boolean;
}

export function BrowserPane({ paneId, url, visible }: BrowserPaneProps) {
  const label = `browser-${paneId}`;
  const hostRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const openedRef = useRef(false);
  const visibleRef = useRef(visible);
  const boundsFrameRef = useRef<number | null>(null);
  /** 串行化 close/open：React StrictMode 重挂载时，过期的 close 不能关掉新实例 */
  const lifecycleRef = useRef<Promise<void>>(Promise.resolve());
  const browserGenerationRef = useRef(0);
  const currentRef = useRef(normalizeUrl(url ?? DEFAULT_URL) || DEFAULT_URL);
  const [address, setAddress] = useState(currentRef.current);
  const [current, setCurrent] = useState(currentRef.current);
  const [options, setOptions] = useState<BrowserOptions>(DEFAULT_OPTIONS);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [openKey, setOpenKey] = useState(0);
  const [nativeReady, setNativeReady] = useState(false);

  // 同一标签的分屏会同时可见；focused 只决定键盘归属，不能隐藏另一个分屏的网页。
  visibleRef.current = visible;

  // 读取引擎里的浏览器安全设置（默认策略立即可用，不阻塞内置浏览器启动）
  useEffect(() => {
    let cancelled = false;
    void daemonRpc
      .request<{ settings?: EngineSettings }>("settings.get", {})
      .then((res) => {
        if (!cancelled && res?.settings?.browser) {
          const next = res.settings.browser;
          setOptions(next);
          if (!url && next.homepage && currentRef.current === DEFAULT_URL && next.homepage !== DEFAULT_URL) {
            const home = normalizeUrl(next.homepage, next.searchEngine);
            if (home) {
              currentRef.current = home;
              setCurrent(home);
              setAddress(home);
            }
          }
        }
      })
      .catch(() => undefined);
    const onSettingsChanged = (event: Event) => {
      const settings = (event as CustomEvent<EngineSettings>).detail;
      if (settings?.browser) setOptions(settings.browser);
    };
    window.addEventListener("myagent:settings-changed", onSettingsChanged);
    return () => {
      cancelled = true;
      window.removeEventListener("myagent:settings-changed", onSettingsChanged);
    };
  }, [url]);

  const syncBounds = useCallback(() => {
    if (!isTauri || !openedRef.current) return;
    if (boundsFrameRef.current !== null) cancelAnimationFrame(boundsFrameRef.current);
    boundsFrameRef.current = requestAnimationFrame(() => {
      boundsFrameRef.current = null;
      const el = hostRef.current;
      if (!el || !visibleRef.current) {
        void invoke("browser_set_visible", { label, visible: false }).catch(() => undefined);
        return;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) {
        void invoke("browser_set_visible", { label, visible: false }).catch(() => undefined);
        return;
      }
      void invoke("browser_set_bounds", {
        label,
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height
      }).catch(() => undefined);
    });
  }, [label]);

  // 页面加载 / 拦截 / 下载事件：地址栏跟随站内跳转，状态提示不依赖 React 覆盖原生视图。
  useEffect(() => {
    if (!isTauri) return;
    let unlisten: UnlistenFn | null = null;
    let cancelled = false;
    void listen<BrowserEventPayload>("browser-event", (message) => {
      if (cancelled || message.payload?.label !== label) return;
      const event = message.payload.event;
      if (!event) return;
      if (event.type === "loadStarted") {
        setLoading(true);
        setError(null);
        if (event.url) {
          currentRef.current = event.url;
          setCurrent(event.url);
          if (document.activeElement !== addressRef.current) setAddress(event.url);
        }
      } else if (event.type === "loadFinished") {
        setLoading(false);
        if (event.url) {
          currentRef.current = event.url;
          setCurrent(event.url);
          if (document.activeElement !== addressRef.current) setAddress(event.url);
        }
      } else if (event.type === "blocked") {
        setLoading(false);
        setError(`已按浏览器安全策略拦截：${event.url ?? "目标地址"}`);
      } else if (event.type === "downloadBlocked") {
        setNotice("下载已被安全策略拦截；可在「设置 → 浏览器」中允许下载。");
      } else if (event.type === "downloadFinished") {
        setNotice(
          event.success
            ? `下载完成：${event.path ?? event.url ?? "文件"}`
            : `下载失败：${event.url ?? "文件"}`
        );
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [label]);

  // 打开 / 安全策略变化时重建子 webview。current 不进依赖：地址变化走 navigate，避免丢页面状态。
  const browserEnabled = options.enabled !== false;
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
    if (!browserEnabled) {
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

    const rect = el.getBoundingClientRect();
    const initial = currentRef.current || DEFAULT_URL;
    const generation = ++browserGenerationRef.current;
    const previous = lifecycleRef.current;
    const operation = previous
      .catch(() => undefined)
      .then(() => invoke("browser_close", { label }).catch(() => undefined))
      .then(() => {
        if (cancelled || generation !== browserGenerationRef.current) return;
        return invoke("browser_open", {
          label,
          url: initial,
          x: visibleRef.current ? rect.left : -10_000,
          y: visibleRef.current ? rect.top : -10_000,
          width: visibleRef.current ? Math.max(rect.width, 1) : 1,
          height: visibleRef.current ? Math.max(rect.height, 1) : 1,
          options
        });
      })
      .then(() => {
        if (cancelled || generation !== browserGenerationRef.current) return;
        openedRef.current = true;
        setNativeReady(true);
        setLoading(true);
        syncBounds();
      })
      .catch((err) => {
        if (!cancelled && generation === browserGenerationRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    lifecycleRef.current = operation.then(() => undefined);

    return () => {
      cancelled = true;
      openedRef.current = false;
      if (generation === browserGenerationRef.current) browserGenerationRef.current++;
      if (boundsFrameRef.current !== null) cancelAnimationFrame(boundsFrameRef.current);
      lifecycleRef.current = lifecycleRef.current
        .catch(() => undefined)
        .then(async () => {
          await invoke("browser_close", { label }).catch(() => undefined);
        });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTauri, label, optionsKey, openKey]);

  // 布局变化：尺寸 / 位置跟随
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

  // 标签 / 整个工作区切走：挪出可视区；切回：恢复真实矩形。
  useEffect(() => {
    if (!isTauri || !openedRef.current) return;
    if (visible) {
      syncBounds();
      void invoke("browser_focus", { label }).catch(() => undefined);
    } else {
      void invoke("browser_set_visible", { label, visible: false }).catch(() => undefined);
    }
  }, [visible, label, syncBounds, nativeReady]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  const navigate = useCallback(
    (raw: string) => {
      const next = normalizeUrl(raw, options.searchEngine);
      if (!next) return;
      setError(null);
      setNotice(null);
      currentRef.current = next;
      setCurrent(next);
      setAddress(next);
      if (!browserEnabled) return;
      if (!isTauri) {
        setReloadKey((key) => key + 1);
        return;
      }
      if (!openedRef.current || !options) {
        setOpenKey((key) => key + 1);
        return;
      }
      setLoading(true);
      void invoke("browser_navigate", { label, url: next, options }).catch((err) => {
        setLoading(false);
        setError(err instanceof Error ? err.message : String(err));
      });
    },
    [browserEnabled, label, options]
  );

  // 响应设置页「打开内置浏览器」或 Agent browser.open 事件
  useEffect(() => {
    const onOpenUrl = (event: Event) => {
      const targetUrl = (event as CustomEvent<{ url?: string }>).detail?.url;
      if (targetUrl) navigate(targetUrl);
    };
    window.addEventListener("myagent:browser-open-url", onOpenUrl);
    return () => window.removeEventListener("myagent:browser-open-url", onOpenUrl);
  }, [navigate]);

  const reload = useCallback(() => {
    setError(null);
    if (isTauri && openedRef.current) {
      setLoading(true);
      void invoke("browser_reload", { label }).catch((err) => {
        setLoading(false);
        setError(err instanceof Error ? err.message : String(err));
      });
      return;
    }
    if (isTauri) setOpenKey((key) => key + 1);
    else setReloadKey((key) => key + 1);
  }, [label]);

  const history = useCallback(
    (direction: "back" | "forward" | "stop") => {
      if (!isTauri || !openedRef.current) return;
      void invoke("browser_history", { label, direction }).catch((err) =>
        setError(err instanceof Error ? err.message : String(err))
      );
    },
    [label]
  );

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
    <div className="flex h-full w-full min-h-0 flex-col bg-surface">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-2">
        <button
          type="button"
          className="rounded p-1 text-fg-muted hover:bg-hover disabled:opacity-35"
          title="后退"
          disabled={!nativeReady && isTauri}
          onClick={() => history("back")}
        >
          <ArrowLeft size={13} />
        </button>
        <button
          type="button"
          className="rounded p-1 text-fg-muted hover:bg-hover disabled:opacity-35"
          title="前进"
          disabled={!nativeReady && isTauri}
          onClick={() => history("forward")}
        >
          <ArrowRight size={13} />
        </button>
        <button
          type="button"
          className="rounded p-1 text-fg-muted hover:bg-hover"
          title={loading ? "停止加载" : t("common.refresh")}
          onClick={() => (loading ? history("stop") : reload())}
        >
          {loading ? <Square size={11} /> : <RefreshCw size={13} className={loading ? "animate-spin" : ""} />}
        </button>
        <button
          type="button"
          className="rounded p-1 text-fg-muted hover:bg-hover"
          title={t("browser.homepage")}
          onClick={() => navigate(options.homepage || DEFAULT_URL)}
        >
          <Home size={13} />
        </button>
        <form
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-1 focus-within:border-amber-border"
          onSubmit={(event) => {
            event.preventDefault();
            navigate(address);
          }}
        >
          {error ? <ShieldAlert size={11} className="shrink-0 text-red" /> : <Globe size={11} className="shrink-0 text-fg-faint" />}
          <input
            ref={addressRef}
            className="min-w-0 flex-1 bg-transparent text-xs text-fg outline-none"
            value={address}
            placeholder="搜索或输入网址"
            spellCheck={false}
            onChange={(event) => setAddress(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setAddress(currentRef.current);
                event.currentTarget.blur();
              }
            }}
          />
        </form>
        <button
          type="button"
          className="rounded p-1 text-fg-muted hover:bg-hover"
          title={t("browser.go")}
          onClick={() => navigate(address)}
        >
          <ArrowRight size={13} />
        </button>
        <button
          type="button"
          className="rounded p-1 text-fg-muted hover:bg-hover"
          title="在系统浏览器中打开"
          onClick={() => void openExternal(currentRef.current).catch((err) => setError(String(err)))}
        >
          <ArrowUpRight size={13} />
        </button>
      </div>

      <div className="flex h-7 shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-subtle/50 px-2 no-scrollbar">
        {QUICK_LINKS.map((item) => (
          <button
            key={item.url}
            type="button"
            className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] transition-colors ${
              current.startsWith(item.url)
                ? "bg-active font-medium text-fg"
                : "text-fg-muted hover:bg-hover hover:text-fg"
            }`}
            onClick={() => navigate(item.url)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="flex shrink-0 items-start gap-2 border-b border-red/25 bg-red-bg px-3 py-1.5 text-[11px] leading-4 text-red">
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
              className="inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-surface px-3.5 py-1.5 text-xs font-medium text-fg hover:bg-hover"
            >
              <Settings2 size={13} />
              {t("browser.openSettings")}
            </button>
          </div>
        )}
        {browserEnabled && !isTauri && (
          <iframe
            key={`${current}-${reloadKey}`}
            className="absolute inset-0 h-full w-full border-0 bg-white"
            src={current}
            title="browser-preview"
            sandbox={iframeSandbox}
            onLoad={() => setLoading(false)}
            onError={() => {
              setLoading(false);
              setError("页面加载失败；部分站点禁止 iframe 嵌入，请使用桌面端安装包。");
            }}
          />
        )}
        {browserEnabled && isTauri && !nativeReady && !error && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-fg-muted">
            正在启动内置浏览器…
          </div>
        )}
      </div>

      <div className="flex h-6 shrink-0 items-center gap-2 border-t border-line bg-subtle px-2 text-[10px] text-fg-faint">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${error ? "bg-red" : loading ? "bg-amber" : "bg-green"}`} />
        <span className="min-w-0 flex-1 truncate" title={notice ?? current}>
          {notice ?? current}
        </span>
        {!isTauri && <span className="shrink-0">{t("browser.previewNote")}</span>}
      </div>
    </div>
  );
}
