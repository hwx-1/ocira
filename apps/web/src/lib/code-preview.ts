/**
 * Web 工作台的代码块安全预览工具：
 * - HTML 原型采用无 allow-same-origin 的隔离沙箱 iframe srcDoc；
 * - SVG 采用 UTF-8 安全 Base64 data URL + <img> 渲染；
 * - Mermaid 采用轻量离线 SVG 渲染（流程图/时序图/饼图），不可识别语法优雅降级为源码。
 */

export type WebCodePreviewKind = "html" | "svg";

export function detectWebPreviewKind(language: string, code: string): WebCodePreviewKind | null {
  const lang = language.trim().toLowerCase();
  const trimmed = code.trim();
  if (!trimmed) return null;
  if (lang === "svg" || (lang === "xml" && /<svg[\s>]/i.test(trimmed))) {
    return /<svg[\s>]/i.test(trimmed) ? "svg" : null;
  }
  if (lang === "html" || lang === "htm") {
    return /<[a-z!][\s\S]*?>/i.test(trimmed) ? "html" : null;
  }
  return null;
}

export function utf8ToBase64Web(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export function buildWebSvgDataUrl(svg: string): string {
  let normalized = svg.trim();
  if (!normalized) return "";
  if (/<svg\b(?![^>]*\bxmlns=)/i.test(normalized)) {
    normalized = normalized.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return `data:image/svg+xml;base64,${utf8ToBase64Web(normalized)}`;
}

export function buildWebHtmlSandboxDoc(rawHtml: string): string {
  const trimmed = rawHtml.trim();
  const isFull = /<!doctype\s+html\b|<html[\s>]/i.test(trimmed);
  if (isFull) return trimmed;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #fff; color: #18181b; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif; line-height: 1.6; }
  body { padding: 16px; }
</style>
</head>
<body>
${trimmed}
</body>
</html>`;
}
