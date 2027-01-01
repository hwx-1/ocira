import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ENGINE_SETTINGS } from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";
import { createBrowserTools, isBrowserUrlAllowed } from "./browser.js";

describe("isBrowserUrlAllowed", () => {
  const base = DEFAULT_ENGINE_SETTINGS.browser;

  it("blocks everything when browser is disabled", () => {
    const res = isBrowserUrlAllowed("https://example.com", { ...base, enabled: false });
    expect(res.ok).toBe(false);
  });

  it("allows http and https by default and blocks non-http schemes", () => {
    expect(isBrowserUrlAllowed("https://example.com", base).ok).toBe(true);
    expect(isBrowserUrlAllowed("http://localhost:3000", base).ok).toBe(true);
    expect(isBrowserUrlAllowed("file:///etc/passwd", base).ok).toBe(false);
    expect(isBrowserUrlAllowed("javascript:alert(1)", base).ok).toBe(false);
  });

  it("enforces blocklist over allowlist including subdomains", () => {
    const cfg = {
      ...base,
      allowedDomains: ["example.com"],
      blockedDomains: ["bad.example.com"]
    };
    expect(isBrowserUrlAllowed("https://docs.example.com", cfg).ok).toBe(true);
    expect(isBrowserUrlAllowed("https://bad.example.com/page", cfg).ok).toBe(false);
    expect(isBrowserUrlAllowed("https://sub.bad.example.com", cfg).ok).toBe(false);
    expect(isBrowserUrlAllowed("https://other.org", cfg).ok).toBe(false);
  });
});

describe("browser tools", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setup(lookup = false, sourceUrl?: string, primarySource = false, canRead = true) {
    const settings = structuredClone(DEFAULT_ENGINE_SETTINGS);
    vi.spyOn(engineSettings, "get").mockReturnValue(settings);
    const get = vi.fn<typeof fetch>().mockRejectedValue(new Error("unexpected HTTP request"));
    vi.stubGlobal("fetch", get);
    const abort = new AbortController();
    const openUrl = vi.fn();
    let live = true;
    const tools = createBrowserTools({ openUrl, lookup, sourceUrl, primarySource, abortSignal: abort.signal,
      live: name => live && (canRead || name !== "browser.fetch") });
    const run = (name: keyof typeof tools, args: unknown, signal?: AbortSignal) =>
      tools[name].execute!(tools[name].parameters.parse(args), { messages: [], toolCallId: "test", abortSignal: signal });
    const read = (url: string, maxChars?: number) => run("browser.fetch", { url, maxChars });
    return { settings, openUrl, get, abort, run, read, revoke: () => { live = false; } };
  }

  it("uses the configured homepage and HTTP for bare local addresses, never credentials or search terms", async () => {
    const { settings, openUrl, run, get } = setup();
    settings.browser.homepage = "localhost:5413/start";
    expect(await run("browser.open", {})).toMatchObject({ opened: true, status: "navigation_requested" });
    expect(openUrl).toHaveBeenCalledWith("http://localhost:5413/start");
    for (const url of ["file:///etc", "javascript:alert(1)", "https://id:pass@example.org", "这是关键词", "data:text/html,1"]) {
      expect(await run("browser.open", { url })).toMatchObject({ ok: false });
    }
    expect(openUrl).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    ["bing", "www.bing.com", "q"], ["google", "www.google.com", "q"],
    ["duckduckgo", "duckduckgo.com", "q"], ["baidu", "www.baidu.com", "wd"]
  ] as const)("searches with %s without cookies, preserving the query and links", async (engine, host, key) => {
    const { settings, run, get } = setup();
    settings.browser.searchEngine = engine;
    get.mockResolvedValueOnce(new Response('<a href="/menu">菜单</a><a href="https://docs.example.org/foo">真实<b>文档</b></a>',
      { headers: { "content-type": "text/html;charset=utf-8" } }));
    const query = "中文 C++ & A?";
    const result = await run("browser.search", { query });
    const [url, options] = get.mock.calls[0];
    expect(new URL(String(url)).hostname).toBe(host);
    expect(new URL(String(url)).searchParams.get(key)).toBe(query);
    expect(options).toMatchObject({ credentials: "omit", redirect: "manual", method: "GET" });
    expect(options?.headers).toMatchObject({ "accept-language": expect.stringContaining("zh-CN") });
    expect(result).toMatchObject({ kind: "search_results", notice: expect.stringContaining("候选来源") });
    expect(result.links[0]).toEqual({ url: "https://docs.example.org/foo", title: "真实 文档" });
  });

  it.each([true, false])("separates a search overview from a requested primary source when reading is allowed (%s)", async canRead => {
    const { get, run, openUrl } = setup(true, undefined, true, canRead);
    get.mockResolvedValueOnce(new Response('<p>unverified summary</p><h2><a href="https://example.org/news">News</a></h2>',
      { headers: { "content-type": "text/html" } }));
    const result = await run("browser.search", { query: "official announcement" });
    expect(result).toMatchObject({ ok: true, kind: "search_results", status: 200,
      links: [{ url: "https://example.org/news", title: "News" }] });
    if (canRead) expect(result).not.toHaveProperty("content");
    else expect(result.content).toContain("unverified summary");
    expect(get).toHaveBeenCalledTimes(1);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("prioritizes actual titles and checks every decoded search destination without navigating", async () => {
    const { settings, get, run, openUrl } = setup();
    settings.browser.searchEngine = "bing";
    settings.browser.blockedDomains = ["blocked.example"];
    const hit = (url: string) => "/ck/a?u=a1" + Buffer.from(url).toString("base64url");
    const source = hit("https://docs.example.org/guide");
    const html = '<a href="/account">账户</a>'.repeat(12)
      + '<a href="https://external.example.org/more">More</a>'
      + `<a href="${source}">docs.example.org</a><h2><a href="${source}">实际<b>文档</b></a></h2>`
      + '<a href="https://docs.example.org/release"><h3>版本说明</h3></a>'
      + ["http://127.0.0.1/admin", "https://blocked.example/", "https://u:p@example.org/", "javascript:alert(1)"]
        .map(url => `<h2><a href="${hit(url)}">禁止</a></h2>`).join("")
      + '<h2><a href="/ck/a?u=invalid">无效</a></h2>';
    get.mockResolvedValueOnce(new Response(html, { headers: { "content-type": "text/html" } }));
    const result = await run("browser.search", { query: "release notes" });
    expect(result.links).toEqual([
      { url: "https://docs.example.org/guide", title: "实际 文档" },
      { url: "https://docs.example.org/release", title: "版本说明" },
      { url: "https://external.example.org/more", title: "More" }
    ]);
    expect(get.mock.calls[0][1]?.headers).not.toHaveProperty("accept-language");
    expect(get).toHaveBeenCalledTimes(1);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("resolves redirects, removes non-content, filters links and limits the visible result", async () => {
    const { settings, read, get } = setup();
    settings.browser.blockedDomains = ["private.test"];
    const html = '<title>A &amp; B</title><style>secret1</style><h1>核心</h1><script>secret2</script>' +
      '<p hidden>secret3</p><span aria-hidden="true">secret4</span><template>secret5</template>' +
      '<a href="post">文章</a><a href="post">重复</a><a href="#top">页顶</a>' +
      '<a href="javascript:void(0)">无效</a><a href="https://private.test./">禁止</a>' +
      '<a href="http://127.0.0.2/">内网</a><p>' + "正文".repeat(800) + "</p>";
    get.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/current/" } }))
      .mockResolvedValueOnce(new Response(html, { headers: { "content-type": "text/html" } }));
    const result = await read("https://test.org/old", 500);
    expect(result).toMatchObject({ ok: true, url: "https://test.org/current/", status: 200, title: "A & B",
      links: [{ url: "https://test.org/current/post", title: "文章" }], truncated: true });
    expect(result.content).toContain("核心");
    expect(result.content).not.toContain("secret");
    expect(result.content).toHaveLength(500);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each(["https://other.org", "http://localhost.:8800", "http://127.0.0.2", "http://192.168.0.2", "http://[::1]/", "file:///etc"])(
    "checks a redirect BEFORE the next request to %s", async location => {
      const { settings, read, get } = setup();
      settings.browser.blockedDomains = ["other.org"];
      get.mockResolvedValueOnce(new Response(null, { status: 307, headers: { location } }));
      expect(await read("https://example.org")).toMatchObject({ ok: false });
      expect(get).toHaveBeenCalledTimes(1);
    });

  it("enforces sandbox and browser rules live even for already supplied tools", async () => {
    const { settings, openUrl, run, read, get } = setup();
    settings.sandbox.networkMode = "off";
    expect(await read("https://example.org")).toMatchObject({ ok: false, error: expect.stringContaining("沙箱") });
    settings.sandbox.networkMode = "restricted";
    settings.sandbox.allowedDomains = ["*.example.org"];
    expect(await run("browser.open", { url: "https://other.test" })).toMatchObject({ ok: false });
    settings.browser.enabled = false;
    expect(await run("browser.open", { url: "https://example.org" })).toMatchObject({ ok: false });
    settings.browser.enabled = true;
    await run("browser.open", { url: "https://docs.example.org" });
    expect(openUrl).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    get.mockImplementationOnce(async () => {
      settings.browser.allowedDomains = ["new.example.org"];
      return new Response("must not be returned");
    });
    const result = await read("https://docs.example.org");
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toHaveProperty("content");
  });

  it("reads the exact bound source once without trusting a retyped path and can follow the next link", async () => {
    const source = "https://example.org/post/392af?item=4%2F1";
    const { get, run, read } = setup(false, source);
    expect(get).not.toHaveBeenCalled();
    get.mockImplementation(async () => new Response("ok"));
    await read(source + "21");
    await read("https://example.org/next");
    await run("browser.fetch", {});
    expect(get.mock.calls.map(([url]) => String(url))).toEqual([source, "https://example.org/next", source]);
  });

  it("checks the bound source against live policy and keeps multiple-link reads explicit", async () => {
    const { get, run, settings } = setup(false, "https://example.org/1");
    settings.browser.blockedDomains = ["example.org"];
    expect(await run("browser.fetch", {})).toMatchObject({ ok: false, error: expect.stringContaining("黑名单") });
    expect(get).not.toHaveBeenCalled();
    expect(() => setup().run("browser.fetch", {})).toThrow();
  });

  it("keeps a failed lookup diagnostic small and omits unrelated error-page links", async () => {
    const { get, read } = setup();
    get.mockResolvedValueOnce(new Response("<h1>Unavailable</h1>" + "x".repeat(2_000)
      + '<a href="/news">Other news</a>', { status: 404, headers: { "content-type": "text/html" } }));
    const result = await read("https://example.org/missing");
    expect(result).toMatchObject({ ok: false, status: 404, truncated: true, links: [] });
    expect(result.content).toHaveLength(500);
  });

  it("stops repeated guesses on a lookup but accepts a real source with the same URL pattern", async () => {
    const { get, read, run } = setup(true);
    get.mockResolvedValueOnce(new Response("gone", { status: 410 }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 }))
      .mockResolvedValueOnce(new Response('<h2><a href="https://example.org/v3.2.1/">Release</a></h2>',
        { headers: { "content-type": "text/html" } }))
      .mockResolvedValueOnce(new Response("verified"));
    expect(await read("https://example.org/v3.2.3/")).toMatchObject({ status: 410 });
    expect(await read("https://example.org/v3.2.2/")).toMatchObject({ status: 404 });
    const url = "https://example.org/v3.2.1/";
    expect(await read(url)).toMatchObject({ ok: false, error: expect.stringContaining("停止重复尝试") });
    expect(get).toHaveBeenCalledTimes(2);
    await run("browser.search", { query: "release" });
    expect(await read(url)).toMatchObject({ ok: true, content: "verified" });
    expect(get).toHaveBeenCalledTimes(4);
  });

  it("does not suppress user-supplied batches of similar addresses", async () => {
    const { get, read } = setup();
    get.mockImplementation(async () => new Response("missing", { status: 404 }));
    for (const id of [1, 2, 3]) expect(await read("https://example.org/v" + id)).toMatchObject({ status: 404 });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("returns usable errors and discards in-flight results after a session changes", async () => {
    const { read, get, revoke } = setup();
    get.mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(new Response("binary", { headers: { "content-type": "application/zip" } }))
      .mockImplementationOnce(async () => { revoke(); return new Response("stale"); });
    expect(await read("https://example.org")).toMatchObject({ ok: false, status: 404 });
    expect(await read("https://example.org")).toMatchObject({ ok: false, error: expect.stringContaining("内容类型") });
    expect(await read("https://example.org")).toMatchObject({ ok: false, error: expect.stringContaining("权限已变化") });
    expect(await read("https://example.org")).toMatchObject({ ok: false });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("cancels on either abort signal", async () => {
    const { abort, run, read, get, openUrl } = setup();
    await expect(run("browser.open", {}, AbortSignal.abort(new Error("cancelled")))).rejects.toThrow("cancelled");
    get.mockImplementationOnce(async () => { abort.abort(new Error("stopped")); return new Response("stale"); });
    await expect(read("https://example.org")).rejects.toThrow("stopped");
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("detects HTTP 200 CAPTCHA redirects, short-circuits repeated fetches on the blocked host, and keeps other hosts working", async () => {
    const { read, get } = setup();
    get
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://kns.cnki.net/verify/home?captchaType=blockPuzzle" } }))
      .mockResolvedValueOnce(new Response("<title>安全验证</title><p>请拖动滑块完成拼图</p>", { status: 200, headers: { "content-type": "text/html" } }))
      .mockResolvedValueOnce(new Response("<title>纺织科技进展</title><h1>三维建模技术在虚拟试衣中的应用</h1>", { status: 200, headers: { "content-type": "text/html" } }));

    const blocked = await read("https://kns.cnki.net/kns8s/defaultresult/index");
    expect(blocked).toMatchObject({
      ok: false,
      status: 200,
      accessBarrier: "captcha",
      barrierHost: "kns.cnki.net",
      redirectedFrom: "https://kns.cnki.net/kns8s/defaultresult/index",
      links: []
    });
    expect(blocked.notice).toContain("browser_search");
    expect(get).toHaveBeenCalledTimes(2);

    // Second fetch to another path on the same blocked host is short-circuited without a network hit.
    const shortCircuited = await read("https://kns.cnki.net/kns8s/AdvSearch");
    expect(shortCircuited).toMatchObject({
      ok: false,
      accessBarrier: "captcha",
      barrierHost: "kns.cnki.net",
      shortCircuited: true
    });
    expect(get).toHaveBeenCalledTimes(2);

    // A different host (journal portal) is NOT affected by the kns.cnki.net barrier.
    const portal = await read("https://fzkj.cbpt.cnki.net/WKG/WebPublication/paperDigest.aspx");
    expect(portal).toMatchObject({ ok: true, title: "纺织科技进展" });
    expect(portal.content).toContain("三维建模技术在虚拟试衣中的应用");
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("detects login redirects and search-engine CAPTCHAs without false-positiving on long articles or localhost", async () => {
    const { read, run, get, settings } = setup();
    const longArticle = "<title>Understanding CAPTCHA &amp; 安全验证</title><article>" + "这是一篇深度技术文章，详细分析人机验证与滑块验证原理。".repeat(200) + "</article>";
    get
      .mockResolvedValueOnce(new Response(longArticle, { status: 200, headers: { "content-type": "text/html" } }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://portal.example.org/login?next=/paper/1" } }))
      .mockResolvedValueOnce(new Response("<title>Sign in</title><p>Please sign in</p>", { status: 200, headers: { "content-type": "text/html" } }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://localhost:3000/login" } }))
      .mockResolvedValueOnce(new Response("<title>Local Login</title><p>Dev login form</p>", { status: 200, headers: { "content-type": "text/html" } }))
      .mockResolvedValueOnce(new Response("<title>Just a moment...</title><p>Verify you are human</p>", { status: 200, headers: { "content-type": "text/html" } }));

    expect(await read("https://blog.example.org/posts/captcha-design")).toMatchObject({ ok: true });
    expect(await read("https://portal.example.org/paper/1")).toMatchObject({
      ok: false, accessBarrier: "login", barrierHost: "portal.example.org"
    });
    expect(await read("http://localhost:3000/dashboard")).toMatchObject({ ok: true, title: "Local Login" });
    settings.browser.searchEngine = "bing";
    expect(await run("browser.search", { query: "虚拟试衣" })).toMatchObject({
      ok: false, kind: "search_results", accessBarrier: "captcha", barrierHost: "www.bing.com"
    });
  });

  it("unwraps DuckDuckGo and Google search redirect targets and enforces domain policy on decoded URLs", async () => {
    const { settings, get, run } = setup();
    settings.browser.blockedDomains = ["blocked.example"];
    settings.browser.searchEngine = "duckduckgo";
    get.mockResolvedValueOnce(new Response(
      '<h2><a href="/l/?uddg=' + encodeURIComponent("https://fzkj.cbpt.cnki.net/paper/1") + '">期刊文章</a></h2>'
      + '<h2><a href="/l/?uddg=' + encodeURIComponent("https://blocked.example/secret") + '">黑名单</a></h2>'
      + '<h2><a href="/l/?uddg=' + encodeURIComponent("http://127.0.0.1/admin") + '">内网</a></h2>',
      { headers: { "content-type": "text/html" } }
    ));
    const ddg = await run("browser.search", { query: "三维建模 虚拟试衣" });
    expect(ddg.links).toEqual([{ url: "https://fzkj.cbpt.cnki.net/paper/1", title: "期刊文章" }]);

    settings.browser.searchEngine = "google";
    get.mockResolvedValueOnce(new Response(
      '<h3><a href="/url?q=' + encodeURIComponent("https://www.cnki.com.cn/Article/123.htm") + '&sa=U">知网空间</a></h3>',
      { headers: { "content-type": "text/html" } }
    ));
    const google = await run("browser.search", { query: "落肩袖版型结构解析" });
    expect(google.links).toEqual([{ url: "https://www.cnki.com.cn/Article/123.htm", title: "知网空间" }]);
  });
});
