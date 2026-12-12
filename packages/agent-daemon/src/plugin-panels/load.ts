import fs from "node:fs";
import path from "node:path";
import { isLexicalPathWithinRoot, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { PANEL_CSP } from "./bridge.js";

const MAX_HTML_BYTES = 2 * 1024 * 1024;

function safePanelFile(root: string, relative: string): string {
  if (!relative || path.isAbsolute(relative) || relative.includes("\0")) throw new Error("面板资源路径非法");
  const realRoot = fs.realpathSync(root);
  const candidate = path.resolve(realRoot, relative);
  if (!isLexicalPathWithinRoot(realRoot, candidate)) throw new Error("面板资源越界");
  if (!fs.existsSync(candidate)) throw new Error(`面板资源不存在: ${relative}`);
  const real = fs.realpathSync(candidate);
  if (!isLexicalPathWithinRoot(realRoot, real)) throw new Error("面板资源符号链接越界");
  if (fs.statSync(real).size > MAX_HTML_BYTES) throw new Error("面板资源超过 2MB");
  return real;
}

function inlineLocalAssets(html: string, root: string, entryDir: string): string {
  // 只处理相对 src/href；http(s)、data、// 和绝对路径保持原样，由 CSP 阻断网络。
  return html.replace(/<(script|link)\b([^>]*)>/gi, (full, tag: string, attrs: string) => {
    const isScript = tag.toLowerCase() === "script";
    const attr = isScript ? /\bsrc\s*=\s*["']([^"']+)["']/i : /\bhref\s*=\s*["']([^"']+\.css(?:\?[^"']*)?)["']/i;
    const match = attr.exec(attrs);
    if (!match) return full;
    const source = match[1];
    if (/^(https?:)?\/\//i.test(source) || source.startsWith("data:") || source.startsWith("/")) return full;
    const relative = source.split(/[?#]/)[0];
    try {
      const file = safePanelFile(root, path.relative(root, path.resolve(entryDir, relative)));
      const content = fs.readFileSync(file, "utf8");
      if (isScript) {
        const withoutSrc = attrs.replace(match[0], "");
        return `<script${withoutSrc}>${content.replace(/<\/script/gi, "<\\/script")}</script>`;
      }
      return `<style>${content}</style>`;
    } catch (error) {
      return `<!-- panel asset ignored: ${error instanceof Error ? error.message : String(error)} -->`;
    }
  });
}

/** 只读取已启用且声明 ui.panel 的包；返回可放入 srcDoc 的自包含 HTML。 */
export function loadPanelHtml(plugin: PluginRecordView): string {
  if (!plugin.enabled) throw new Error("插件未启用");
  if (!plugin.manifest.panel) throw new Error("插件未声明 panel.entry");
  if (!plugin.manifest.permissions.some((p) => p.permission === "ui.panel")) throw new Error("缺少 ui.panel 权限");
  if (!plugin.source.root) throw new Error("面板缺少来源目录");
  const root = fs.realpathSync(plugin.source.root);
  const entry = safePanelFile(root, plugin.manifest.panel.entry);
  if (!entry.toLowerCase().endsWith(".html") && !entry.toLowerCase().endsWith(".htm")) throw new Error("面板入口必须是 HTML");
  let html = fs.readFileSync(entry, "utf8");
  if (Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) throw new Error("面板 HTML 超过 2MB");
  html = inlineLocalAssets(html, root, path.dirname(entry));
  const csp = `<meta http-equiv="Content-Security-Policy" content="${PANEL_CSP.replaceAll('"', "&quot;")}">`;
  if (/<head[^>]*>/i.test(html)) html = html.replace(/<head[^>]*>/i, (head) => `${head}${csp}`);
  else html = `${csp}${html}`;
  return html;
}
