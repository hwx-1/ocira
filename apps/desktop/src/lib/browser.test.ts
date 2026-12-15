import { beforeEach, describe, expect, it } from "vitest";
import {
  clearBrowserHistory,
  formatDisplayUrl,
  importBrowserBookmarks,
  isLocalUrl,
  isBrowserAddressAllowed,
  loadBrowserBookmarks,
  loadBrowserHistory,
  parseBookmarksFile,
  recordBrowserVisit,
  removeBrowserHistoryEntry,
  resolveBrowserAddress,
  resolveLinkTarget
} from "./browser";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    }
  };
}

describe("browser utilities", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: createMemoryStorage(),
      configurable: true
    });
  });

  it("identifies local development URLs accurately", () => {
    expect(isLocalUrl("http://localhost:5173/dashboard")).toBe(true);
    expect(isLocalUrl("http://127.0.0.1:3000")).toBe(true);
    expect(isLocalUrl("http://0.0.0.0:8080/api")).toBe(true);
    expect(isLocalUrl("http://[::1]:1420")).toBe(true);
    expect(isLocalUrl("http://my-app.local/test")).toBe(true);
    expect(isLocalUrl("https://github.com/openai/codex")).toBe(false);
    expect(isLocalUrl("https://example.com")).toBe(false);
  });

  it("navigates web addresses and searches only when explicitly enabled", () => {
    expect(resolveBrowserAddress(" localhost:5173/guide#top ")).toBe("http://localhost:5173/guide#top");
    expect(resolveBrowserAddress("[::1]:1420")).toBe("http://[::1]:1420/");
    expect(resolveBrowserAddress("api.dev.local:3000/v1")).toBe("http://api.dev.local:3000/v1");
    expect(resolveBrowserAddress("docs.example.com/help?q=1")).toBe("https://docs.example.com/help?q=1");
    expect(resolveBrowserAddress("北京 天气", "google")).toBe("https://www.google.com/search?q=%E5%8C%97%E4%BA%AC%20%E5%A4%A9%E6%B0%94");
    expect(resolveBrowserAddress("开发 问题")).toBeNull();
  });

  it("rejects malformed addresses, unsupported schemes and embedded credentials", () => {
    for (const value of ["", "file:///folder", "javascript:void(0)", "data:text/plain,note", "https://user:pass@example.com", "https:///example.com", "https://example.com:99999", "https://my site.test"]) {
      expect(resolveBrowserAddress(value, "bing")).toBeNull();
    }
  });

  it("matches allowed subdomains and gives blocked rules priority", () => {
    const settings = { allowedDomains: [" .example.com "], blockedDomains: ["blocked.example.com"] };
    expect(isBrowserAddressAllowed("https://docs.example.com/", settings)).toBe(true);
    expect(isBrowserAddressAllowed("https://blocked.example.com/", settings)).toBe(false);
    expect(isBrowserAddressAllowed("https://notexample.com/", settings)).toBe(false);
  });

  it("formats display URL according to showFullUrl preference", () => {
    expect(formatDisplayUrl("https://www.github.com/org/repo?tab=issues#top", false)).toBe("github.com");
    expect(formatDisplayUrl("https://www.github.com/org/repo?tab=issues#top", true)).toBe(
      "https://www.github.com/org/repo?tab=issues#top"
    );
    expect(formatDisplayUrl("http://localhost:5173/settings?tab=browser", false)).toBe("localhost:5173");
    expect(formatDisplayUrl("https://docs.example.com:443/guide", false)).toBe("docs.example.com");
  });

  it("routes web vs local links according to preferences and enabled flag", () => {
    expect(resolveLinkTarget("https://example.com", { enabled: true, webLinkTarget: "external", localLinkTarget: "in-app" })).toBe("external");
    expect(resolveLinkTarget("https://example.com", { enabled: true, webLinkTarget: "in-app", localLinkTarget: "external" })).toBe("in-app");
    expect(resolveLinkTarget("http://localhost:3000", { enabled: true, webLinkTarget: "external", localLinkTarget: "in-app" })).toBe("in-app");
    expect(resolveLinkTarget("http://localhost:3000", { enabled: true, webLinkTarget: "in-app", localLinkTarget: "external" })).toBe("external");
    expect(resolveLinkTarget("http://localhost:3000", { enabled: false, localLinkTarget: "in-app" })).toBe("external");
  });

  it("records, deduplicates, removes, and clears browsing history", () => {
    const first = recordBrowserVisit("https://example.com/a", "Page A");
    const second = recordBrowserVisit("https://example.com/b", "Page B");
    recordBrowserVisit("https://example.com/a", "Page A Updated");

    const list = loadBrowserHistory();
    expect(list).toHaveLength(2);
    expect(list[0].url).toBe("https://example.com/a");
    expect(list[0].title).toBe("Page A Updated");
    expect(list[0].visitCount).toBe(2);
    expect(second?.id).toBeTruthy();

    removeBrowserHistoryEntry(first!.id);
    expect(loadBrowserHistory()).toHaveLength(1);

    clearBrowserHistory();
    expect(loadBrowserHistory()).toHaveLength(0);
  });

  it("parses Netscape HTML bookmark exports and Chrome-style JSON", () => {
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
      <DL><p>
        <DT><A HREF="https://docs.rs/tauri">Tauri &amp; Rust Docs</A>
        <DT><A HREF="http://localhost:5173/">Local Dev</A>
        <DT><A HREF="javascript:void(0)">Ignore me</A>
      </DL>`;
    const parsedHtml = parseBookmarksFile(html);
    expect(parsedHtml).toEqual([
      { url: "https://docs.rs/tauri", title: "Tauri & Rust Docs" },
      { url: "http://localhost:5173/", title: "Local Dev" }
    ]);

    const chromeJson = JSON.stringify({
      roots: {
        bookmark_bar: {
          children: [{ name: "GitHub", url: "https://github.com" }]
        }
      }
    });
    const parsedJson = parseBookmarksFile(chromeJson);
    expect(parsedJson).toEqual([{ url: "https://github.com", title: "GitHub" }]);

    const res1 = importBrowserBookmarks(parsedHtml);
    expect(res1).toEqual({ imported: 2, skipped: 0 });
    const res2 = importBrowserBookmarks(parsedHtml);
    expect(res2).toEqual({ imported: 0, skipped: 2 });
    expect(loadBrowserBookmarks()).toHaveLength(2);
  });
});
