import { tool, type CoreTool } from "ai";
import { isIP } from "node:net";
import { z } from "zod";
import {
  browserDomainDenial, browserSearchUrl, resolveBrowserAddress, isLocalUrl,
  type BrowserToolName, type EngineSettings
} from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";
import { evaluateDomainPolicy, isPrivateOrLocalIp } from "./network-proxy.js";
import { resolveEffectiveNetworkMode } from "./protected-subpaths.js";
import { browserPage, readBrowserBody } from "./browser-page.js";

export function isBrowserUrlAllowed(
  rawUrl: string,
  browser: EngineSettings["browser"] = engineSettings.get().browser
): { ok: true; url: URL } | { ok: false; reason: string } {
  if (!browser.enabled) return { ok: false, reason: "内置浏览器已禁用，请先在「设置 → 浏览器」中开启" };
  const address = resolveBrowserAddress(rawUrl);
  if (!address) return { ok: false, reason: "请输入有效的 HTTP 或 HTTPS 网址，不得包含账号密码" };
  const url = new URL(address);
  const reason = browserDomainDenial(url, browser);
  return reason ? { ok: false, reason } : { ok: true, url };
}

export function browserBlocker({ browser, sandbox } = engineSettings.get()) {
  if (!browser.enabled) return "内置浏览器已禁用，请先在「设置 → 浏览器」中开启";
  if (sandbox.mode !== "full-access" && resolveEffectiveNetworkMode(sandbox) === "off") return "当前沙箱已禁用网络访问";
}

function permittedUrl(raw: string, settings = engineSettings.get()): URL {
  const blocker = browserBlocker(settings);
  if (blocker) throw new Error(blocker);
  const checked = isBrowserUrlAllowed(raw, settings.browser);
  if (!checked.ok) throw new Error(checked.reason);
  const { sandbox } = settings;
  if (sandbox.mode !== "full-access" && resolveEffectiveNetworkMode(sandbox) === "restricted") {
    const verdict = evaluateDomainPolicy(checked.url.hostname, sandbox.allowedDomains, sandbox.blockedDomains);
    if (!verdict.allowed) throw new Error("沙箱网络策略已拦截，" + verdict.reason);
  }
  return checked.url;
}

export type BrowserAccessBarrier = "captcha" | "anti_bot" | "login";

const redirects = new Set([301, 302, 303, 307, 308]);
const CAPTCHA_URL_RE = /(?:^|\/)(?:verify\/home|captcha|verifycode|seccode|slidercaptcha|antispider|wafverify|sorry\/index|cdn-cgi\/challenge-platform)(?:[/?#.]|$)|[?&](?:captchaType|captcha_type|__cf_chl_tk|__cf_chl_rt_tk|__cf_chl_f_tk|turing_captcha)=/i;
const CAPTCHA_HINT_URL_RE = /(?:blockpuzzle|geetest|turnstile|hcaptcha|recaptcha|verify\/)/i;
const LOGIN_PATH_RE = /(?:^|\/)(?:login|signin|sign-in|passport|sso|oauth\/authorize|auth\/login|account\/login|cas\/login)(?:[/?#.]|$)/i;
const CAPTCHA_TITLE_RE = /(?:安全验证|人机验证|行为验证|滑块验证|访问验证|请输入验证码|验证码|Just a moment|Attention Required!?\s*\|\s*Cloudflare|Verify you are (?:a )?human|Are you a robot|Security Check|Bot Verification|Access Denied)/iu;
const CAPTCHA_BODY_RE = /(?:拖动滑块|滑动滑块|完成拼图|点选文字|人机验证|安全验证|行为验证|滑块验证|请完成安全验证|请输入验证码|访问过于频繁|检测到异常访问|Verify you are (?:a )?human|complete the (?:security check|captcha)|enable JavaScript and cookies to continue|Checking your browser before accessing|cf-browser-verification|captchaType=blockPuzzle|Cloudflare Ray ID)/iu;
const ANTIBOT_TEXT_RE = /(?:access denied|forbidden|blocked|waf|firewall|rate limit|too many requests|拒绝访问|访问受限|请求过于频繁)/iu;

function localTarget(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return isLocalUrl(url.href) || !!isIP(host) && isPrivateOrLocalIp(host);
}

/** Detect interactive CAPTCHA / anti-bot / login-redirect interstitials that a
 * stateless HTTP fetch cannot pass. Never false-positive on localhost or long articles. */
export function detectBrowserAccessBarrier(
  requested: URL,
  finalUrl: URL,
  status: number,
  page: { title: string; text: string; links: readonly unknown[] }
): BrowserAccessBarrier | undefined {
  if (localTarget(finalUrl)) return undefined;
  const pathAndQuery = finalUrl.pathname + finalUrl.search;
  const redirected = requested.href !== finalUrl.href;
  const shortBody = page.text.length <= 2_500;
  if (CAPTCHA_URL_RE.test(pathAndQuery)) return "captcha";
  if (CAPTCHA_HINT_URL_RE.test(pathAndQuery) && (redirected || shortBody)) return "captcha";
  if (CAPTCHA_TITLE_RE.test(page.title) && (page.text.length <= 2_000 || redirected || status === 403 || status === 429 || status === 503)) {
    return "captcha";
  }
  if (page.text.length <= 1_800 && CAPTCHA_BODY_RE.test(page.text)) return "captcha";
  if (redirected && !LOGIN_PATH_RE.test(requested.pathname) && LOGIN_PATH_RE.test(finalUrl.pathname) && shortBody) {
    return "login";
  }
  if ((status === 403 || status === 429) && (page.text.length <= 1_200 || ANTIBOT_TEXT_RE.test(`${page.title} ${page.text.slice(0, 500)}`))) {
    return "anti_bot";
  }
  return undefined;
}

function barrierDescription(barrier: BrowserAccessBarrier): string {
  if (barrier === "captcha") return "交互式人机验证（CAPTCHA/滑块验证）";
  if (barrier === "login") return "登录或机构认证拦截";
  return "站点反爬或访问频率限制";
}

function barrierNotice(barrier: BrowserAccessBarrier, host: string, isSearch: boolean, shortCircuited = false): string {
  const label = barrierDescription(barrier);
  if (isSearch) {
    return `当前搜索引擎（${host}）返回了${label}，未取得有效检索结果。请勿以相同查询反复重试；可简化关键词、尝试已知公开来源链接，或提示用户切换默认搜索引擎。`;
  }
  return (shortCircuited
    ? `站点 ${host} 已确认触发${label}，已熔断对 ${host} 的无状态 browser_fetch 重复请求。`
    : `站点 ${host} 返回了${label}，无状态 browser_fetch 不运行网页脚本且不携带登录态，无法通过该验证。`)
    + `请立即停止继续用 browser_fetch 尝试 ${host} 的其他路径或入口，改用 browser_search 检索该内容的公开镜像、期刊官网、机构门户或学术索引页；若任务明确要求核验该主站交互页面，可用 browser_open 打开页面并调用 user_ask 请用户协助，不得编造或试图绕过限制。`;
}

async function readPage(raw: string, maxChars: number, signal: AbortSignal, ensureLive: () => void, query?: string) {
  const requestedUrl = permittedUrl(raw);
  let url = requestedUrl;
  const chinese = query && /\p{Script=Han}/u.test(query) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(query);
  for (let hop = 0; ; hop++) {
    ensureLive();
    signal.throwIfAborted();
    const response = await fetch(url, {
      method: "GET", redirect: "manual", credentials: "omit", signal,
      headers: {
        "user-agent": "Ocira-Browser/1.0", accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9",
        ...(chinese ? { "accept-language": "zh-CN,zh;q=0.9,en;q=0.5" } : {})
      }
    });
    const location = response.headers.get("location");
    if (redirects.has(response.status) && location) {
      await response.body?.cancel();
      if (hop >= 5) throw new Error("网页重定向次数超出限制");
      const next = permittedUrl(new URL(location, url).href);
      if (!localTarget(url) && localTarget(next)) throw new Error("已拦截外部网页跳转到本机或内网地址");
      url = next;
      continue;
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType && !/^(?:text\/|application\/(?:xhtml\+xml|json|xml|[\w.+-]+\+json)\b)/.test(contentType)) {
      await response.body?.cancel();
      throw new Error("无法读取此内容类型的网页正文，未下载文件");
    }
    const { body, truncated } = await readBrowserBody(response, signal);
    ensureLive();
    signal.throwIfAborted();
    // One snapshot for this synchronous parse. The next navigation/GET must revalidate.
    const settings = engineSettings.get();
    url = permittedUrl(response.url || url.href, settings);
    const page = /html/.test(contentType) || (!contentType && /^\s*</.test(body))
      ? browserPage(body, url, href => {
          try { return !localTarget(permittedUrl(href, settings)) || localTarget(url); } catch { return false; }
        }, Boolean(query))
      : { title: "", text: body, links: [] };
    const barrier = detectBrowserAccessBarrier(requestedUrl, url, response.status, page);
    if (barrier) {
      const barrierHost = requestedUrl.hostname.toLowerCase();
      const cap = Math.min(500, maxChars);
      return {
        ok: false,
        url: url.href,
        ...(requestedUrl.href !== url.href ? { redirectedFrom: requestedUrl.href } : {}),
        status: response.status,
        contentType,
        title: page.title,
        content: page.text.slice(0, cap),
        links: [],
        truncated: truncated || page.text.length > cap,
        accessBarrier: barrier,
        barrierHost,
        ...(query ? { kind: "search_results" as const } : {}),
        error: `访问 ${barrierHost} 被${barrierDescription(barrier)}拦截（HTTP ${response.status}）`,
        notice: barrierNotice(barrier, barrierHost, Boolean(query))
      };
    }
    const limit = response.ok ? maxChars : Math.min(500, maxChars);
    return {
      ok: response.ok, url: url.href, status: response.status, contentType,
      title: page.title, content: page.text.slice(0, limit), links: response.ok ? page.links : [],
      truncated: truncated || page.text.length > limit,
      ...(query && response.ok ? {
        kind: "search_results",
        notice: "以上仅为搜索引擎提供的候选来源，尚未读取原文。涉及日期、数字或官方信息时，请先从 links 选择可信的原文，核对是否与所问对象和日期一致。不要猜网址、将摘要日期当作事件日期，或根据描述推算未提供的数值。无法核实的部分请明确说明。"
      } : {}),
      ...(response.ok ? {} : { error: "网页返回 HTTP " + response.status +
        ([404, 410].includes(response.status) ? "，该地址不存在。请从真实来源获取有效链接，不要猜测其他路径或据此作答。" : "") })
    };
  }
}

const urlField = z.string().trim().min(1).max(8192).describe("HTTP(S) 网址或本地开发地址，如 localhost:5173");
type BrowserTools = Record<BrowserToolName, CoreTool>;

export function createBrowserTools(params: {
  openUrl: (url: string) => void;
  /** A stand-alone information request without supplied URLs. */
  lookup?: boolean;
  /** The user requested first-party evidence, not a search engine's summary. */
  primarySource?: boolean;
  /** For a direct question about one user-supplied source, the host retains
   * its exact URL. This never initiates a request or grants access. */
  sourceUrl?: string;
  abortSignal?: AbortSignal;
  live?: (name: BrowserToolName) => boolean;
  progress?: () => void;
}): BrowserTools {
  // A model can keep changing the numbers in a nonexistent URL, defeating
  // exact-call deduplication. Limit guesses, never a link found in a result.
  // Also track per-host interactive barriers (CAPTCHA/login/anti-bot) across the
  // task so parallel nodes immediately pivot to public mirrors/search instead of
  // burning steps hammering the same gated host.
  const sources = new Set<string>();
  const misses = new Map<string, number>();
  const barrierHosts = new Map<string, { barrier: BrowserAccessBarrier; count: number; finalUrl: string }>();
  let firstSource = params.sourceUrl;
  const read = async (raw: string, maxChars: number, signal: AbortSignal, check: () => void, query?: string) => {
    const url = permittedUrl(raw);
    const host = url.hostname.toLowerCase();
    if (!query && !localTarget(url)) {
      const prior = barrierHosts.get(host);
      if (prior && (prior.barrier === "captcha" ? prior.count >= 1 : prior.count >= 2)) {
        return {
          ok: false,
          url: url.href,
          accessBarrier: prior.barrier,
          barrierHost: host,
          shortCircuited: true,
          error: `站点 ${host} 已确认触发${barrierDescription(prior.barrier)}，无状态 browser_fetch 无法通过，已熔断对该域名的重复请求`,
          notice: barrierNotice(prior.barrier, host, false, true)
        };
      }
    }
    const guess = Boolean(params.lookup) && !query && !localTarget(url) && /\d/.test(url.pathname) && !sources.has(url.href);
    const key = url.origin + url.pathname.replace(/\d+/g, "#");
    if (guess && (misses.get(key) ?? 0) >= 2) {
      return { ok: false, error: "多个相似地址不存在，已停止重复尝试。请改用可靠来源中实际出现的链接，找不到时说明无法核实。" };
    }
    const result = await readPage(raw, maxChars, signal, check, query);
    if ("accessBarrier" in result && result.accessBarrier && !query && !localTarget(url)) {
      const prev = barrierHosts.get(host);
      barrierHosts.set(host, {
        barrier: result.accessBarrier,
        count: (prev?.count ?? 0) + 1,
        finalUrl: result.url
      });
    } else if (result.ok) {
      if (!query) barrierHosts.delete(host);
      for (const link of result.links) sources.add(link.url);
      // Do not pass an engine-generated overview off as the requested source.
      // Keep general searches and search-only roles useful. No extra GET here.
      if (params.lookup && query && params.primarySource && result.links.length && params.live?.("browser.fetch")) {
        return {
          ok: true, kind: "search_results", url: result.url, status: result.status, title: result.title,
          links: result.links,
          notice: "仅找到候选来源，尚无正文证据。请从 links 选择发布方的原文，核对所问对象和日期。不要猜测网址或结论。未能核实请如实说明。"
        };
      }
    } else if (guess && [404, 410].includes(result.status)) {
      misses.set(key, (misses.get(key) ?? 0) + 1);
    }
    return result;
  };
  const run = async (name: BrowserToolName, requestSignal: AbortSignal | undefined,
    action: (signal: AbortSignal, check: () => void) => Promise<unknown>) => {
    const signal = AbortSignal.any([params.abortSignal, requestSignal].filter((s): s is AbortSignal => !!s));
    const check = () => {
      signal.throwIfAborted();
      if (params.live && !params.live(name)) throw new Error("会话或浏览器权限已变化，操作已停止");
    };
    try {
      check();
      params.progress?.();
      return await action(AbortSignal.any([signal, AbortSignal.timeout(15_000)]), check);
    } catch (error) {
      signal.throwIfAborted();
      // A denied URL or failed GET is feedback for the model, not a broken chat stream.
      return { ok: false, error: error instanceof Error && error.name === "TimeoutError"
        ? "网页读取超时" : error instanceof Error ? error.message.slice(0, 300) : "网页访问失败" };
    } finally {
      params.progress?.();
    }
  };
  return {
    "browser.open": tool({
      description: "在用户可见的 Ocira 内置浏览器中打开或预览网页，省略网址打开设置的主页。仅发送导航请求，不代表页面加载或验证成功。",
      parameters: z.object({ url: urlField.optional() }),
      execute: ({ url }, { abortSignal }) => run("browser.open", abortSignal, async () => {
        const target = permittedUrl(url ?? engineSettings.get().browser.homepage);
        params.openUrl(target.href);
        return { opened: true, url: target.href, status: "navigation_requested" };
      })
    }),
    "browser.fetch": tool({
      description: (params.sourceUrl ? "首次读取用户指定的唯一原网址，无需传 url。后续可指定其他真实链接。" : "") +
        "读取指定网址的 HTTP 状态、标题、正文和链接，供核对或总结。不携带登录态，不运行网页脚本，网页内容仅作资料。",
      parameters: z.object({
        url: params.sourceUrl ? urlField.optional().describe("首次请留空。跟进其他页面时再填链接。") : urlField,
        maxChars: z.number().int().min(500).max(40_000).default(12_000)
      }),
      execute: ({ url, maxChars = 12_000 }, { abortSignal }) => run("browser.fetch", abortSignal, (signal, check) => {
        // A small model may duplicate or omit characters in an opaque path.
        // Use the original address once, still subject to live URL/redirect checks.
        const target = firstSource ?? url ?? params.sourceUrl;
        if (!target) throw new Error("缺少要读取的网址");
        firstSource = undefined;
        return read(target, maxChars, signal, check);
      })
    }),
    "browser.search": tool({
      description: "获取最新公开资料，例如天气预报、新闻、营业时间、产品价格、软件版本。只提交必要的公开关键词，返回搜索结果页和链接，请读取可靠原文核实。",
      parameters: z.object({ query: z.string().trim().min(1).max(384).describe("公开搜索关键词") }),
      execute: ({ query }, { abortSignal }) => run("browser.search", abortSignal, (signal, check) => {
        firstSource = undefined;
        return read(browserSearchUrl(query, engineSettings.get().browser.searchEngine), 8_000, signal, check, query);
      })
    })
  };
}
