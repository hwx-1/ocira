import { DEFAULT_ENGINE_SETTINGS, type BrowserSearchEngine, type EngineSettings } from "@myagent/protocol-sdk";
import { openExternal } from "./cloud-client";

export type BrowserSettings = EngineSettings["browser"];

export interface BrowserHistoryEntry {
  id: string;
  url: string;
  title: string;
  visitedAt: number;
  visitCount: number;
}

export interface BrowserBookmark {
  id: string;
  url: string;
  title: string;
  createdAt: number;
}

export interface BrowserDownloadEntry {
  id: string;
  url: string;
  path: string | null;
  success: boolean;
  createdAt: number;
}

export interface BrowserAnnotationPayload {
  url: string;
  note: string;
  screenshotDataUrl?: string;
}

export const BROWSER_HISTORY_EVENT = "myagent:browser-history-changed";
export const BROWSER_BOOKMARKS_EVENT = "myagent:browser-bookmarks-changed";
export const BROWSER_ANNOTATE_EVENT = "myagent:browser-annotate";

const SETTINGS_CACHE_KEY = "myagent.desktop.browser.settings";
const HISTORY_KEY = "myagent.desktop.browser.history";
const BOOKMARKS_KEY = "myagent.desktop.browser.bookmarks";
const DOWNLOADS_KEY = "myagent.desktop.browser.downloads";
const MAX_HISTORY = 500;
const MAX_BOOKMARKS = 200;
const MAX_DOWNLOADS = 200;

let cachedSettings: BrowserSettings | null = null;

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function emitEvent(name: string, detail?: unknown) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  }
}

/** 同步引擎侧浏览器设置快照，供 Markdown 链接等非设置页组件即时读取 */
export function syncBrowserSettingsSnapshot(browser: BrowserSettings) {
  cachedSettings = { ...DEFAULT_ENGINE_SETTINGS.browser, ...browser };
  const store = safeStorage();
  if (store) {
    try {
      store.setItem(SETTINGS_CACHE_KEY, JSON.stringify(cachedSettings));
    } catch {
      /* ignore quota */
    }
  }
}

export function getBrowserSettingsSnapshot(): BrowserSettings {
  if (cachedSettings) return cachedSettings;
  const store = safeStorage();
  if (store) {
    try {
      const raw = store.getItem(SETTINGS_CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<BrowserSettings>;
        cachedSettings = { ...DEFAULT_ENGINE_SETTINGS.browser, ...parsed };
        return cachedSettings;
      }
    } catch {
      /* ignore corrupt cache */
    }
  }
  return DEFAULT_ENGINE_SETTINGS.browser;
}

/** 判断是否为本地开发 URL（localhost / 127.0.0.1 / 0.0.0.0 / ::1 / *.local） */
export function isLocalUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "[::1]" ||
      host.endsWith(".local") ||
      host.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

const SEARCH_URLS: Record<BrowserSearchEngine, (query: string) => string> = {
  bing: (query) => `https://www.bing.com/search?q=${encodeURIComponent(query)}`,
  google: (query) => `https://www.google.com/search?q=${encodeURIComponent(query)}`,
  duckduckgo: (query) => `https://duckduckgo.com/?q=${encodeURIComponent(query)}`,
  baidu: (query) => `https://www.baidu.com/s?wd=${encodeURIComponent(query)}`
};

/** Accept web addresses only. A search is permitted only for text typed into the address bar. */
export function resolveBrowserAddress(
  raw: string,
  searchEngine?: BrowserSearchEngine
): string | null {
  const value = raw.trim();
  if (!value) return null;
  const looksLikeHost =
    /^(?:(?:localhost|0\.0\.0\.0|127\.0\.0\.1|\[::1\])|(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+)(?::\d+)?(?:[/?#]|$)/iu.test(value);
  let candidate: string;
  if (/^https?:\/\//i.test(value)) {
    candidate = value;
  } else if (looksLikeHost) {
    candidate = `${isLocalUrl(value) ? "http" : "https"}://${value}`;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(value) || /^\/\//.test(value) || !searchEngine) {
    return null;
  } else {
    return (SEARCH_URLS[searchEngine] ?? SEARCH_URLS.bing)(value);
  }
  // Do not accept implicit repairs of malformed URLs or embed credentials in browser history.
  if (/[\\\s]/.test(candidate) || /^https?:\/\/\//i.test(candidate)) return null;
  try {
    const parsed = new URL(candidate);
    return parsed.hostname && !parsed.username && !parsed.password ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Mirror Tauri's direct-navigation domain checks for immediate feedback and preview mode. */
export function isBrowserAddressAllowed(url: string, settings: Pick<BrowserSettings, "allowedDomains" | "blockedDomains">): boolean {
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase();
  const matches = (pattern: string) => {
    const domain = pattern.trim().replace(/^\.+/, "").toLowerCase();
    return domain !== "" && (host === domain || host.endsWith(`.${domain}`));
  };
  return (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    !settings.blockedDomains.some(matches) &&
    (settings.allowedDomains.length === 0 || settings.allowedDomains.some(matches));
}

/** 地址栏显示格式：开启「显示完整 URL」时展示全路径/参数/片段，关闭时仅展示简洁域名（本地或自定义端口保留端口） */
export function formatDisplayUrl(rawUrl: string, showFullUrl: boolean): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || showFullUrl) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return trimmed;
    const host = parsed.hostname.replace(/^www\./i, "");
    const defaultPort = (parsed.protocol === "https:" && parsed.port === "443") || (parsed.protocol === "http:" && parsed.port === "80");
    return parsed.port && !defaultPort ? `${host}:${parsed.port}` : host;
  } catch {
    return trimmed;
  }
}

/** 根据浏览器偏好决定链接在内置浏览器还是系统默认浏览器打开 */
export function resolveLinkTarget(
  rawUrl: string,
  browser: Partial<BrowserSettings> = getBrowserSettingsSnapshot()
): "in-app" | "external" {
  const merged = { ...DEFAULT_ENGINE_SETTINGS.browser, ...browser };
  if (!merged.enabled) return "external";
  return isLocalUrl(rawUrl) ? merged.localLinkTarget : merged.webLinkTarget;
}

/** 统一的智能链接打开入口：按「网页 URL / 本地 URL 打开位置」自动分流 */
export async function openSmartUrl(
  rawUrl: string,
  browser: Partial<BrowserSettings> = getBrowserSettingsSnapshot()
): Promise<void> {
  const url = rawUrl.trim();
  if (!url) return;
  const target = resolveLinkTarget(url, browser);
  if (target === "in-app" && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("myagent:open-browser", { detail: { url } }));
    return;
  }
  await openExternal(url);
}

/** 从 URL 提取默认可读标题 */
export function fallbackTitleForUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/\/$/, "") : "";
    return `${parsed.host}${path}`.slice(0, 80);
  } catch {
    return rawUrl.slice(0, 80);
  }
}

// ---------- 浏览历史记录 ----------

export function loadBrowserHistory(): BrowserHistoryEntry[] {
  const store = safeStorage();
  if (!store) return [];
  try {
    const raw = store.getItem(HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is BrowserHistoryEntry => Boolean(item && typeof item.url === "string"))
      .sort((a, b) => (b.visitedAt ?? 0) - (a.visitedAt ?? 0));
  } catch {
    return [];
  }
}

function saveBrowserHistory(entries: BrowserHistoryEntry[]) {
  const store = safeStorage();
  if (store) {
    try {
      store.setItem(HISTORY_KEY, JSON.stringify(entries.slice(0, MAX_HISTORY)));
    } catch {
      /* ignore */
    }
  }
  emitEvent(BROWSER_HISTORY_EVENT);
}

export function recordBrowserVisit(rawUrl: string, title?: string): BrowserHistoryEntry | null {
  const url = rawUrl.trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const now = Date.now();
  const list = loadBrowserHistory();
  const existingIdx = list.findIndex((item) => item.url === url);
  const cleanTitle = title?.trim() || (existingIdx >= 0 ? list[existingIdx].title : "") || fallbackTitleForUrl(url);
  const entry: BrowserHistoryEntry =
    existingIdx >= 0
      ? {
          ...list[existingIdx],
          title: cleanTitle,
          visitedAt: now,
          visitCount: (list[existingIdx].visitCount || 1) + 1
        }
      : {
          id: `h_${now}_${Math.random().toString(36).slice(2, 8)}`,
          url,
          title: cleanTitle,
          visitedAt: now,
          visitCount: 1
        };
  const next = [entry, ...list.filter((_, idx) => idx !== existingIdx)].slice(0, MAX_HISTORY);
  saveBrowserHistory(next);
  return entry;
}

export function removeBrowserHistoryEntry(id: string) {
  const next = loadBrowserHistory().filter((item) => item.id !== id);
  saveBrowserHistory(next);
}

export function clearBrowserHistory() {
  saveBrowserHistory([]);
}

export function subscribeBrowserHistory(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(BROWSER_HISTORY_EVENT, listener);
  return () => window.removeEventListener(BROWSER_HISTORY_EVENT, listener);
}

// ---------- 书签与外部浏览器书签导入 ----------

export function loadBrowserBookmarks(): BrowserBookmark[] {
  const store = safeStorage();
  if (!store) return [];
  try {
    const raw = store.getItem(BOOKMARKS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is BrowserBookmark => Boolean(item && typeof item.url === "string"));
  } catch {
    return [];
  }
}

function saveBrowserBookmarks(items: BrowserBookmark[]) {
  const store = safeStorage();
  if (store) {
    try {
      store.setItem(BOOKMARKS_KEY, JSON.stringify(items.slice(0, MAX_BOOKMARKS)));
    } catch {
      /* ignore */
    }
  }
  emitEvent(BROWSER_BOOKMARKS_EVENT);
}

export function isBookmarked(rawUrl: string): boolean {
  const url = rawUrl.trim();
  return loadBrowserBookmarks().some((item) => item.url === url);
}

export function toggleBrowserBookmark(rawUrl: string, title?: string): boolean {
  const url = rawUrl.trim();
  if (!/^https?:\/\//i.test(url)) return false;
  const list = loadBrowserBookmarks();
  if (list.some((item) => item.url === url)) {
    saveBrowserBookmarks(list.filter((item) => item.url !== url));
    return false;
  }
  const entry: BrowserBookmark = {
    id: `bm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    url,
    title: title?.trim() || fallbackTitleForUrl(url),
    createdAt: Date.now()
  };
  saveBrowserBookmarks([entry, ...list]);
  return true;
}

export function removeBrowserBookmark(id: string) {
  saveBrowserBookmarks(loadBrowserBookmarks().filter((item) => item.id !== id));
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

/** 解析 Chrome / Safari / Edge / Firefox 导出的书签 HTML、JSON 或纯文本 URL 列表 */
export function parseBookmarksFile(text: string): Array<{ url: string; title: string }> {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const results: Array<{ url: string; title: string }> = [];
  const seen = new Set<string>();
  const push = (url: string, title?: string) => {
    const cleanUrl = url.trim();
    if (!/^https?:\/\//i.test(cleanUrl) || seen.has(cleanUrl)) return;
    seen.add(cleanUrl);
    results.push({ url: cleanUrl, title: (title?.trim() || fallbackTitleForUrl(cleanUrl)).slice(0, 80) });
  };

  // 1) 尝试 JSON（数组 / { bookmarks } / { history } / Chrome Bookmarks roots）
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const walk = (node: unknown) => {
        if (!node) return;
        if (typeof node === "string") {
          push(node);
          return;
        }
        if (Array.isArray(node)) {
          for (const item of node) walk(item);
          return;
        }
        if (typeof node === "object") {
          const obj = node as Record<string, unknown>;
          if (typeof obj.url === "string") {
            push(obj.url, typeof obj.name === "string" ? obj.name : typeof obj.title === "string" ? obj.title : undefined);
          }
          for (const val of Object.values(obj)) {
            if (Array.isArray(val) || (val && typeof val === "object")) walk(val);
          }
        }
      };
      walk(parsed);
      if (results.length > 0) return results;
    } catch {
      /* fallback to HTML / text */
    }
  }

  // 2) Netscape Bookmark HTML（Chrome / Safari / Edge / Firefox 导出格式）
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(trimmed)) !== null) {
    const href = decodeHtmlEntities(match[1]);
    const label = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    push(href, label);
  }
  if (results.length > 0) return results;

  // 3) 纯文本按行提取 URL
  for (const line of trimmed.split(/\r?\n/)) {
    const urlMatch = line.match(/https?:\/\/[^\s"'<>]+/i);
    if (urlMatch) push(urlMatch[0]);
  }
  return results;
}

export function importBrowserBookmarks(entries: Array<{ url: string; title?: string }>): { imported: number; skipped: number } {
  const existing = loadBrowserBookmarks();
  const existingUrls = new Set(existing.map((b) => b.url));
  const added: BrowserBookmark[] = [];
  let skipped = 0;
  const now = Date.now();
  for (const item of entries) {
    const url = item.url.trim();
    if (!/^https?:\/\//i.test(url) || existingUrls.has(url)) {
      skipped++;
      continue;
    }
    existingUrls.add(url);
    added.push({
      id: `bm_${now}_${added.length}_${Math.random().toString(36).slice(2, 6)}`,
      url,
      title: item.title?.trim() || fallbackTitleForUrl(url),
      createdAt: now
    });
  }
  if (added.length > 0) {
    saveBrowserBookmarks([...added, ...existing]);
  }
  return { imported: added.length, skipped };
}

export function subscribeBrowserBookmarks(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(BROWSER_BOOKMARKS_EVENT, listener);
  return () => window.removeEventListener(BROWSER_BOOKMARKS_EVENT, listener);
}

// ---------- 下载历史记录 ----------

export function loadBrowserDownloads(): BrowserDownloadEntry[] {
  const store = safeStorage();
  if (!store) return [];
  try {
    const raw = store.getItem(DOWNLOADS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function recordBrowserDownload(entry: Omit<BrowserDownloadEntry, "id" | "createdAt">) {
  const list = loadBrowserDownloads();
  const next: BrowserDownloadEntry = {
    ...entry,
    id: `dl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: Date.now()
  };
  const store = safeStorage();
  if (store) {
    try {
      store.setItem(DOWNLOADS_KEY, JSON.stringify([next, ...list].slice(0, MAX_DOWNLOADS)));
    } catch {
      /* ignore */
    }
  }
}

export function clearBrowserDownloads() {
  const store = safeStorage();
  if (store) {
    try {
      store.removeItem(DOWNLOADS_KEY);
    } catch {
      /* ignore */
    }
  }
}

/** 发送内置浏览器批注（及可选截图）到工作区任务输入框 */
export function dispatchBrowserAnnotation(payload: BrowserAnnotationPayload) {
  emitEvent(BROWSER_ANNOTATE_EVENT, payload);
}
