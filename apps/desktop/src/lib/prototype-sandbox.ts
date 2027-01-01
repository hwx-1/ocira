/**
 * 安全 HTML / SVG 原型沙箱构建器与本地相对资源内联工具：
 *
 * 安全红线：
 * 1. 所有 HTML 原型必须在 `<iframe sandbox="allow-scripts allow-forms allow-modals">` 中运行，
 *    **严禁**赋予 `allow-same-origin`，彻底隔离主窗口 DOM、localStorage 与 Tauri IPC；
 * 2. SVG 预览严格通过 UTF-8 安全的 data URL + `<img>` 渲染，不把原始 `<svg>` 注入主 DOM；
 * 3. 本地 HTML 相对资源内联仅允许同目录及子目录或显式相对路径，拒绝协议外链与越权协议。
 */

export const PREVIEW_BRIDGE_CHANNEL = "ocira-preview";

export type PreviewBridgeMessage =
  | { channel: typeof PREVIEW_BRIDGE_CHANNEL; id: string; type: "ready" }
  | { channel: typeof PREVIEW_BRIDGE_CHANNEL; id: string; type: "height"; height: number }
  | { channel: typeof PREVIEW_BRIDGE_CHANNEL; id: string; type: "error"; message: string; line?: number; col?: number }
  | { channel: typeof PREVIEW_BRIDGE_CHANNEL; id: string; type: "console"; level: "error" | "warn"; message: string }
  | { channel: typeof PREVIEW_BRIDGE_CHANNEL; id: string; type: "link"; href: string };

export function parsePreviewBridgeMessage(data: unknown, expectedId: string): PreviewBridgeMessage | null {
  if (!data || typeof data !== "object") return null;
  const msg = data as Record<string, unknown>;
  if (msg.channel !== PREVIEW_BRIDGE_CHANNEL || msg.id !== expectedId) return null;
  switch (msg.type) {
    case "ready":
      return { channel: PREVIEW_BRIDGE_CHANNEL, id: expectedId, type: "ready" };
    case "height":
      return typeof msg.height === "number" && Number.isFinite(msg.height)
        ? { channel: PREVIEW_BRIDGE_CHANNEL, id: expectedId, type: "height", height: msg.height }
        : null;
    case "error":
      return typeof msg.message === "string"
        ? {
            channel: PREVIEW_BRIDGE_CHANNEL,
            id: expectedId,
            type: "error",
            message: msg.message,
            line: typeof msg.line === "number" ? msg.line : undefined,
            col: typeof msg.col === "number" ? msg.col : undefined
          }
        : null;
    case "console":
      return (msg.level === "error" || msg.level === "warn") && typeof msg.message === "string"
        ? { channel: PREVIEW_BRIDGE_CHANNEL, id: expectedId, type: "console", level: msg.level, message: msg.message }
        : null;
    case "link":
      return typeof msg.href === "string" && /^https?:\/\//i.test(msg.href)
        ? { channel: PREVIEW_BRIDGE_CHANNEL, id: expectedId, type: "link", href: msg.href }
        : null;
    default:
      return null;
  }
}

/** 将 UTF-8 字符串安全转为 Base64（支持中文/Emoji 与大体积 SVG，避免 btoa 报错或栈溢出） */
export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let chunk = "";
    for (let j = 0; j < slice.length; j++) chunk += String.fromCharCode(slice[j]);
    binary += chunk;
  }
  return btoa(binary);
}

/** 为 SVG 补全缺失的 xmlns 并构造安全 data URL（供 <img> 渲染，脚本不会在主 DOM 执行） */
export function buildSvgDataUrl(svgSource: string): string {
  let normalized = svgSource.trim();
  if (!normalized) return "";
  if (/<svg\b(?![^>]*\bxmlns=)/i.test(normalized)) {
    normalized = normalized.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return `data:image/svg+xml;base64,${utf8ToBase64(normalized)}`;
}

/** 转义内联脚本中的闭合标签，防止注入逃逸 */
function escapeScriptClose(value: string): string {
  return value.replace(/<\/script/gi, "<\\/script");
}

function buildBridgeScript(previewId: string, autoHeight: boolean): string {
  const safeId = escapeScriptClose(JSON.stringify(previewId));
  const safeChannel = JSON.stringify(PREVIEW_BRIDGE_CHANNEL);
  return `<script data-ocira-bridge="1">
(function(){
  var ID = ${safeId};
  var CH = ${safeChannel};
  function send(payload){
    try { window.parent.postMessage(Object.assign({ channel: CH, id: ID }, payload), "*"); } catch (e) {}
  }
  function fmt(args){
    var out = [];
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a instanceof Error) out.push(a.stack || a.message || String(a));
      else if (typeof a === "object" && a !== null) {
        try { out.push(JSON.stringify(a)); } catch (e) { out.push(String(a)); }
      } else out.push(String(a));
    }
    return out.join(" ").slice(0, 800);
  }
  window.addEventListener("error", function(ev){
    send({ type: "error", message: String((ev && ev.message) || "Runtime error").slice(0, 800), line: ev && ev.lineno, col: ev && ev.colno });
  });
  window.addEventListener("unhandledrejection", function(ev){
    var reason = ev && ev.reason;
    var msg = reason instanceof Error ? (reason.message || String(reason)) : String(reason || "Unhandled promise rejection");
    send({ type: "error", message: msg.slice(0, 800) });
  });
  ["error", "warn"].forEach(function(level){
    var orig = console[level];
    if (typeof orig === "function") {
      console[level] = function(){
        send({ type: "console", level: level, message: fmt(arguments) });
        return orig.apply(console, arguments);
      };
    }
  });
  document.addEventListener("click", function(ev){
    var el = ev.target;
    while (el && el.tagName !== "A") el = el.parentElement;
    if (!el) return;
    var href = (el.getAttribute("href") || "").trim();
    if (!href) return;
    if (href.charAt(0) === "#") {
      var target = href.length > 1 ? document.getElementById(href.slice(1)) : null;
      if (target) { ev.preventDefault(); target.scrollIntoView({ behavior: "smooth" }); }
      return;
    }
    ev.preventDefault();
    if (/^https?:\\/\\//i.test(href)) send({ type: "link", href: href });
  }, true);
  function reportHeight(){
    ${autoHeight ? `var b = document.body, d = document.documentElement;
    if (!b || !d) return;
    var h = Math.max(b.scrollHeight || 0, d.scrollHeight || 0, b.offsetHeight || 0);
    if (h > 0) send({ type: "height", height: h });` : ""}
  }
  window.addEventListener("load", function(){
    send({ type: "ready" });
    reportHeight();
    ${autoHeight ? `if (typeof ResizeObserver === "function" && document.body) {
      var timer = null;
      var ro = new ResizeObserver(function(){
        if (timer) clearTimeout(timer);
        timer = setTimeout(reportHeight, 60);
      });
      ro.observe(document.body);
    }` : ""}
  });
})();
</script>`;
}

/**
 * 构建可安全投入沙箱 iframe `srcDoc` 的 HTML 文档：
 * - 完整 HTML 文档保留作者原始样式与结构，仅注入桥接脚本；
 * - HTML 片段自动包裹标准 HTML5 壳与适配明暗主题的基础排版。
 */
export function buildHtmlSandboxDoc(
  rawHtml: string,
  options: { previewId: string; theme: "light" | "dark"; autoHeight?: boolean }
): string {
  const trimmed = rawHtml.trim();
  const bridge = buildBridgeScript(options.previewId, Boolean(options.autoHeight));
  const isFullDocument = /<!doctype\s+html\b|<html[\s>]/i.test(trimmed);

  if (!isFullDocument) {
    const isDark = options.theme === "dark";
    const bg = isDark ? "#18181b" : "#ffffff";
    const fg = isDark ? "#ececec" : "#18181b";
    return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${options.theme}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${bridge}
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: ${bg}; color: ${fg}; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", Roboto, sans-serif; line-height: 1.6; }
  body { padding: 16px; }
</style>
</head>
<body>
${trimmed}
</body>
</html>`;
  }

  // 完整文档：尽量注入到 <head> 最前以便捕获后续脚本错误，不改动作者视觉样式
  if (/<head\b[^>]*>/i.test(trimmed)) {
    return trimmed.replace(/<head\b[^>]*>/i, (match) => `${match}\n${bridge}`);
  }
  if (/<html\b[^>]*>/i.test(trimmed)) {
    return trimmed.replace(/<html\b[^>]*>/i, (match) => `${match}\n<head>${bridge}</head>`);
  }
  return `${bridge}\n${trimmed}`;
}

/** 解析工作区相对路径（支持 / 与 \ 分隔符，忽略外链与锚点） */
export function resolveRelativeWorkspacePath(baseFilePath: string, relativeRef: string): string | null {
  const ref = relativeRef.trim();
  if (!ref || ref.startsWith("#") || ref.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(ref)) {
    return null;
  }
  const cleanRef = ref.split(/[?#]/)[0]?.trim() ?? "";
  if (!cleanRef || cleanRef.startsWith("/") || cleanRef.startsWith("\\")) return null;

  const useBackslash = baseFilePath.includes("\\") && !baseFilePath.includes("/");
  const normalizedBase = baseFilePath.replace(/\\/g, "/");
  const lastSlash = normalizedBase.lastIndexOf("/");
  if (lastSlash < 0) return null;
  const dirParts = normalizedBase.slice(0, lastSlash).split("/");
  const leadingSlash = normalizedBase.startsWith("/");
  const stack = dirParts.filter((part) => part.length > 0);

  for (const segment of cleanRef.replace(/\\/g, "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  const joined = (leadingSlash ? "/" : "") + stack.join("/");
  return useBackslash ? joined.replace(/\//g, "\\") : joined;
}

export interface LocalAssetReadResult {
  content: string;
  binary: boolean;
}

const MAX_INLINED_ASSETS = 16;
const MAX_INLINED_ASSET_CHARS = 512_000;

/**
 * 为工作区 HTML 原型自动内联本地相对 CSS / JS / SVG 资源，
 * 使沙箱 iframe 在无同源磁盘访问权限的前提下依然能完整还原多文件原型。
 */
export async function inlineLocalHtmlAssets(
  html: string,
  htmlFilePath: string,
  readFile: (absPath: string) => Promise<LocalAssetReadResult | null>
): Promise<string> {
  if (!htmlFilePath.trim()) return html;

  let remaining = MAX_INLINED_ASSETS;
  const cache = new Map<string, Promise<LocalAssetReadResult | null>>();
  const load = (ref: string) => {
    const abs = resolveRelativeWorkspacePath(htmlFilePath, ref);
    if (!abs || remaining <= 0) return Promise.resolve(null);
    const existing = cache.get(abs);
    if (existing) return existing;
    remaining--;
    const pending = readFile(abs).catch(() => null);
    cache.set(abs, pending);
    return pending;
  };

  let output = html;

  // 1) <link rel="stylesheet" href="./style.css">
  const linkMatches = [...output.matchAll(/<link\b([^>]*?)>/gi)];
  for (const match of linkMatches) {
    const attrs = match[1];
    if (!/\brel\s*=\s*["']?stylesheet["']?/i.test(attrs)) continue;
    const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (!hrefMatch) continue;
    const loaded = await load(hrefMatch[1]);
    if (!loaded || loaded.binary || loaded.content.length > MAX_INLINED_ASSET_CHARS) continue;
    const safeCss = loaded.content.replace(/<\/style/gi, "<\\/style");
    output = output.replace(match[0], `<style data-inlined-from="${hrefMatch[1].replace(/"/g, "&quot;")}">\n${safeCss}\n</style>`);
  }

  // 2) <script src="./app.js"></script>
  const scriptMatches = [...output.matchAll(/<script\b([^>]*?)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/gi)];
  for (const match of scriptMatches) {
    const src = match[2];
    const loaded = await load(src);
    if (!loaded || loaded.binary || loaded.content.length > MAX_INLINED_ASSET_CHARS) continue;
    const preservedAttrs = `${match[1]} ${match[3]}`.replace(/\bsrc\s*=\s*["'][^"']+["']/gi, "").trim();
    const safeJs = escapeScriptClose(loaded.content);
    output = output.replace(
      match[0],
      `<script ${preservedAttrs} data-inlined-from="${src.replace(/"/g, "&quot;")}">\n${safeJs}\n</script>`
    );
  }

  // 3) <img src="./icon.svg"> (text SVG assets)
  const imgMatches = [...output.matchAll(/<img\b([^>]*?)\bsrc\s*=\s*["']([^"']+\.svg(?:[?#][^"']*)?)["']([^>]*)>/gi)];
  for (const match of imgMatches) {
    const src = match[2];
    const loaded = await load(src);
    if (!loaded || loaded.binary || loaded.content.length > MAX_INLINED_ASSET_CHARS) continue;
    const dataUrl = buildSvgDataUrl(loaded.content);
    if (!dataUrl) continue;
    output = output.replace(match[0], `<img${match[1]}src="${dataUrl}"${match[3]}>`);
  }

  return output;
}
