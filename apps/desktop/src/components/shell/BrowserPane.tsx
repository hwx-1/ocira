import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, RefreshCw } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import type { EngineSettings } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import { t } from "../../lib/i18n";

/**
 * 内置浏览器 pane：
 * - Tauri 壳内：在主窗口里开一个子 webview，位置尺寸跟随布局，标签隐藏时挪出可视区；
 *   域名黑白名单 / JS / 下载 / 弹窗开关由 Rust 侧按设置页「浏览器」强制执行。
 * - 浏览器预览：退化为 iframe（很多站点用 X-Frame-Options 禁止嵌入，会显示空白）。
 */

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

type BrowserOptions = EngineSettings["browser"];

const DEFAULT_OPTIONS: BrowserOptions = {
  allowDownloads: false,
  allowPopups: false,
  enableJavaScript: true,
  allowedDomains: [],
  blockedDomains: []
};

const DEFAULT_URL = "https://www.bing.com";

function normalizeUrl(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  return `https://${value}`;
}

interface BrowserPaneProps {
  paneId: string;
  url?: string;
  /** 标签页是否可见：不可见时把子 webview 挪出可视区 */
  visible: boolean;
}

export function BrowserPane({ paneId, url, visible }: BrowserPaneProps) {
  const label = `browser-${paneId}`;
  const hostRef = useRef<HTMLDivElement>(null);
  const openedRef = useRef(false);
  const [address, setAddress] = useState(url ?? DEFAULT_URL);
  const [current, setCurrent] = useState(url ?? DEFAULT_URL);
  const [options, setOptions] = useState<BrowserOptions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // 读取引擎里的浏览器安全设置（单一事实来源在 settings.json）
  useEffect(() => {
    let cancelled = false;
    void daemonRpc
      .request<{ settings: EngineSettings }>("settings.get", {})
      .then((res) => {
        if (!cancelled) setOptions(res.settings.browser);
      })
      .catch(() => {
        if (!cancelled) setOptions(DEFAULT_OPTIONS);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const syncBounds = useCallback(() => {
    const el = hostRef.current;
    if (!el || !isTauri || !openedRef.current) return;
    const rect = el.getBoundingClientRect();
    void invoke("browser_set_bounds", {
      label,
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height
    }).catch(() => undefined);
  }, [label]);

  // 打开 / 关闭子 webview；安全策略变化时重开（策略只能在创建时生效）
  const optionsKey = options ? JSON.stringify(options) : "";
  useEffect(() => {
    if (!isTauri || !options) return;
    const el = hostRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    openedRef.current = false;
    void invoke("browser_open", {
      label,
      url: current,
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
      options
    })
      .then(() => {
        openedRef.current = true;
        setError(null);
      })
      .catch((err) => setError(String(err)));
    return () => {
      openedRef.current = false;
      void invoke("browser_close", { label }).catch(() => undefined);
    };
    // current 不进依赖：地址变化走 navigate，避免重开丢页面状态
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTauri, label, optionsKey]);

  // 地址变化：导航（同样受 Rust 侧策略校验）
  useEffect(() => {
    if (!isTauri || !openedRef.current || !options) return;
    void invoke("browser_navigate", { label, url: current, options }).catch((err) => setError(String(err)));
  }, [current, isTauri, label, options]);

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

  // 标签切走：挪出可视区；切回：重新同步真实矩形
  useEffect(() => {
    if (!isTauri || !openedRef.current) return;
    void invoke("browser_set_visible", { label, visible }).catch(() => undefined);
    if (visible) syncBounds();
  }, [visible, label, syncBounds]);

  const go = () => {
    const next = normalizeUrl(address);
    if (!next) return;
    setAddress(next);
    setCurrent(next);
  };

  /** 刷新：壳内重新导航到当前地址；预览模式强制重建 iframe */
  const reload = () => {
    if (isTauri && openedRef.current && options) {
      void invoke("browser_navigate", { label, url: current, options }).catch((err) => setError(String(err)));
      return;
    }
    setReloadKey((key) => key + 1);
  };

  return (
    <div className="flex h-full w-full min-h-0 flex-col bg-surface">
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-line px-2">
        <input
          className="min-w-0 flex-1 rounded-md border border-line bg-surface px-2 py-1 text-xs text-fg outline-none focus:border-amber-border"
          value={address}
          placeholder="https://"
          onChange={(e) => setAddress(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") go();
          }}
        />
        <button type="button" className="rounded p-1 text-fg-muted hover:bg-hover" title={t("browser.go")} onClick={go}>
          <ArrowRight size={13} />
        </button>
        <button
          type="button"
          className="rounded p-1 text-fg-muted hover:bg-hover"
          title={t("common.refresh")}
          onClick={reload}
        >
          <RefreshCw size={13} />
        </button>
      </div>

      <div className="relative min-h-0 flex-1">
        {/* 子 webview 覆盖在这个区域上（壳内）；预览模式用 iframe */}
        <div ref={hostRef} className="h-full w-full" />
        {!isTauri && (
          <iframe
            key={reloadKey}
            className="absolute inset-0 h-full w-full border-0"
            src={current}
            title="browser-preview"
            sandbox="allow-scripts allow-same-origin allow-forms"
          />
        )}
        {error && (
          <div className="absolute inset-x-0 top-0 bg-red-bg px-3 py-1.5 text-xs text-red">{error}</div>
        )}
        {!isTauri && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-subtle/90 px-3 py-1 text-[11px] text-fg-faint">
            {t("browser.previewNote")}
          </div>
        )}
      </div>
    </div>
  );
}
