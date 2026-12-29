import type { BrowserSearchEngine, EngineSettings } from "./settings.js";

// The SDK has no DOM or Node dependency. Both the desktop and daemon use WHATWG URL.
declare const URL: new (input: string) => {
  hostname: string; username: string; password: string; href: string;
};

/** 判断是否为本地开发 URL（localhost / 127.0.0.1 / 0.0.0.0 / ::1 / *.local） */
export function isLocalUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    return (
      host === "localhost" ||
      /^127(?:\.\d+){3}$/.test(host) ||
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

export function browserSearchUrl(query: string, engine: BrowserSearchEngine): string {
  return (SEARCH_URLS[engine] ?? SEARCH_URLS.bing)(query.trim());
}

/** Address-bar input may include a search. URL tools must omit searchEngine. */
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
    return browserSearchUrl(value, searchEngine);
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

/** Apply to each navigation, including every redirect, before contacting the host. */
export function browserDomainDenial(url: { hostname: string }, settings: Pick<EngineSettings["browser"], "allowedDomains" | "blockedDomains">) {
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  const matches = (pattern: string) => {
    const domain = pattern.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
    return domain !== "" && (host === domain || host.endsWith("." + domain));
  };
  if (settings.blockedDomains.some(matches)) return "域名命中浏览器黑名单: " + host;
  if (settings.allowedDomains.length && !settings.allowedDomains.some(matches)) return "域名不在浏览器白名单内: " + host;
  return undefined;
}
