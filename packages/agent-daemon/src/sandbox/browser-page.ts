import { TextDecoder } from "node:util";
import { parse, type DefaultTreeAdapterTypes } from "parse5";

// Bound the decoded response too. Compressed pages can be much larger than Content-Length.
const MAX_BYTES = 2 * 1024 * 1024;

export async function readBrowserBody(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) return { body: "", truncated: false };
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(response.headers.get("content-type") ?? "")?.[1];
  let decoder: TextDecoder;
  try { decoder = new TextDecoder(charset); } catch { decoder = new TextDecoder(); }
  const parts: string[] = [];
  let remaining = MAX_BYTES;
  try {
    while (remaining > 0) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(decoder.decode(value.subarray(0, remaining), { stream: true }));
      remaining -= value.byteLength;
    }
    parts.push(decoder.decode());
    return { body: parts.join(""), truncated: remaining <= 0 };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

const ignored = new Set(["script", "style", "noscript", "template", "svg", "iframe", "object"]);
const blocks = new Set(["p", "div", "li", "tr", "section", "article", "br", "h1", "h2", "h3", "h4", "h5", "h6"]);
const clean = (value: string) => value.replace(/\s+/g, " ").trim();

function safeExternalTarget(raw: string | null, allowed: (url: string) => boolean): string | undefined {
  if (!raw) return;
  try {
    const target = new URL(raw);
    if (/^https?:$/.test(target.protocol) && target.href.length <= 2048 && allowed(target.href)) return target.href;
  } catch { /* An invalid target is not a usable source. */ }
}

// Search engines often wrap public destinations in tracking redirect URLs.
// Never fetch that link here. Every decoded destination must pass the exact
// same domain, credential and local-network checks as the original href.
function searchDestination(href: string, origin: URL, allowed: (url: string) => boolean) {
  const link = new URL(href);
  if (link.origin !== origin.origin) return href;
  if (/^(?:www|cn)\.bing\.com$/i.test(link.hostname) && link.pathname === "/ck/a") {
    const value = link.searchParams.get("u");
    if (!value?.startsWith("a1")) return;
    try {
      return safeExternalTarget(Buffer.from(value.slice(2), "base64url").toString("utf8"), allowed);
    } catch { return; }
  }
  if (/^(?:(?:www|html|lite)\.)?duckduckgo\.com$/i.test(link.hostname) && link.pathname === "/l/") {
    return safeExternalTarget(link.searchParams.get("uddg"), allowed);
  }
  if (/^(?:www\.)?google\.com$/i.test(link.hostname) && link.pathname === "/url") {
    return safeExternalTarget(link.searchParams.get("q") ?? link.searchParams.get("url"), allowed);
  }
  return href;
}

/** No JavaScript, session cookies or subresource loads. Only expose HTTP links that pass policy. */
export function browserPage(html: string, origin: URL, allowed: (url: string) => boolean, search = false) {
  const document = parse(html);
  type Node = DefaultTreeAdapterTypes.Node;
  type Link = { title: string; url: string };
  const stack: { node: Node; link?: Link; title?: boolean; heading?: boolean }[] = [{ node: document }];
  const links = new Map<string, Link>();
  const headings = new Set<Link>();
  const parts: string[] = [];
  let title = "";
  let hrefs = 0;
  let base = origin;
  while (stack.length) {
    const frame = stack.pop()!;
    const { node } = frame;
    let { link } = frame;
    if ("value" in node) {
      const value = clean(node.value);
      if (!value) continue;
      if (frame.title) title = value.slice(0, 400);
      else parts.push(value);
      if (link && frame.heading) headings.add(link);
      if (link && link.title.length < 160) link.title = clean(link.title + " " + value).slice(0, 160);
    }
    if (!("childNodes" in node)) continue;
    const tag = "tagName" in node ? node.tagName : "";
    if (ignored.has(tag)) continue;
    if (blocks.has(tag)) parts.push("\n");
    if ("attrs" in node) {
      if (node.attrs.some(a => a.name === "hidden" || a.name === "aria-hidden" && a.value === "true")) continue;
      if (tag === "a" || tag === "base") {
        const href = node.attrs.find(a => a.name === "href")?.value.trim();
        if (href && !href.startsWith("#") && href.length <= 2048 && ++hrefs <= 128) {
          try {
            const target = new URL(href, base);
            if (tag === "base" && base === origin && /^https?:$/.test(target.protocol)) base = target;
            else if (tag === "a" && target.href.length <= 2048 && (!links.has(target.href) || frame.heading) && allowed(target.href)) {
              link = { url: target.href, title: "" };
              links.set(target.href, link);
            }
          } catch { /* malformed links are not navigation targets */ }
        }
      }
    }
    const heading = search && (frame.heading || tag === "h2" || tag === "h3");
    for (let i = node.childNodes.length - 1; i >= 0; i--) {
      stack.push({ node: node.childNodes[i]!, link, title: tag === "title", heading });
    }
  }
  const text = parts.join(" ").replace(/ *\n[ \n]*/g, "\n").trim();
  // A page may contain more navigation links than the whole link budget.
  // Prefer actual result headings, including both <a><h3> and <h2><a>.
  let candidates = [...links.values()].filter(item => item.title);
  if (search) {
    const sources = new Map<string, Link>();
    for (const item of [...headings, ...links.values()]) {
      if (!item.title) continue;
      const url = searchDestination(item.url, origin, allowed);
      if (!url || sources.has(url) || !headings.has(item) && new URL(url).origin === origin.origin) continue;
      sources.set(url, { title: item.title, url });
      if (sources.size === 12) break;
    }
    candidates = [...sources.values()];
  } else {
    const rank = (item: Link) => Number(new URL(item.url).origin === origin.origin);
    candidates.sort((a, b) => rank(a) - rank(b));
  }
  let linkBudget = 6_000;
  const results = candidates.filter(item => {
    const cost = item.title.length + item.url.length;
    if (cost > linkBudget) return false;
    linkBudget -= cost;
    return true;
  });
  return { title, text, links: results.slice(0, 16) };
}
