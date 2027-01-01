import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { stripTurnFollowUpBlock } from "@myagent/protocol-sdk";
import { AlertCircle, AlertTriangle, Check, Code2, Copy, Eye, Info, Lightbulb, PanelRightOpen, ShieldAlert } from "lucide-react";
import { useAssetPreview } from "../../lib/asset-preview-cache";
import { openSmartUrl } from "../../lib/browser";
import { highlightCode, SYNTAX_TOKEN_CLASS, type SyntaxToken } from "../../lib/code-highlight";
import {
  detectCodeBlockPreviewKind,
  isTsvSource,
  previewKindLabel,
  slugifyHeading,
  type PreviewKind
} from "../../lib/preview-types";
import { resolveRelativeWorkspacePath } from "../../lib/prototype-sandbox";
import { usePreviewStore } from "../../store/preview";
import { HtmlSandboxFrame } from "../preview/HtmlSandboxFrame";
import { MermaidView } from "../preview/MermaidView";
import { SvgPreviewView } from "../preview/SvgPreviewView";
import { TablePreviewView } from "../preview/TablePreviewView";

/**
 * 轻量 Markdown 渲染（零依赖，流式安全）：
 * 围栏代码块（带语言标签、复制、HTML/SVG/Mermaid/CSV 一键预览与右侧画布联动）、
 * 标题锚点、GitHub Callout 引用、分隔线、表格、有序 / 无序 / 任务列表（支持缩进嵌套）、
 * 行内代码、粗体、斜体、删除线、图片（支持远程与工作区本地相对路径）与链接（支持锚点与相对文档跳转）。
 * 未闭合的代码围栏（流式输出中途）按代码块渲染，避免闪烁。
 */

type Block =
  | { kind: "code"; lang: string; content: string; open: boolean }
  | { kind: "heading"; level: number; text: string }
  | { kind: "hr" }
  | { kind: "quote"; text: string }
  | { kind: "table"; header: string[]; align: Array<"left" | "center" | "right" | null>; rows: string[][] }
  | { kind: "list"; items: ListItem[]; ordered: boolean; start: number }
  | { kind: "para"; text: string };

interface ListItem {
  text: string;
  checked?: boolean;
  children: Block[];
}

export interface MarkdownDocumentContextValue {
  /** 当前 Markdown 文件的工作区绝对路径，用于解析相对图片与相对文档链接 */
  basePath?: string;
  /** 点击相对文件链接时的回调 */
  onOpenRelativePath?: (absPath: string) => void;
  /** 是否默认渲染闭合的 Mermaid 代码块（默认 true） */
  autoPreviewMermaid?: boolean;
  /** 当前主题（供 Mermaid / HTML 沙箱同步明暗外观） */
  theme?: "light" | "dark";
}

export const MarkdownDocumentContext = React.createContext<MarkdownDocumentContextValue | null>(null);

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([\w#+.-]*)\s*$/;

function isTableSep(line: string) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

/** 检测「AI 纯输出代码但未包裹 ``` 围栏」的情况，自动包装为代码块以便高亮排版与一键复制 */
function normalizeBareCodeBlock(src: string): string {
  const trimmed = src.trim();
  if (!trimmed || trimmed.includes("```") || trimmed.includes("~~~")) return src;
  // 1. 合法 JSON 对象 / 数组
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        return `\`\`\`json\n${trimmed}\n\`\`\``;
      }
    } catch {
      // 不是合法 JSON，继续走通用判断
    }
  }
  const lines = trimmed.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length < 2) return src;
  const first = lines[0].trim();
  // 2. Shebang 或完整 HTML/XML 文档
  if (first.startsWith("#!/")) {
    const lang = /python/i.test(first) ? "python" : /node|ts/i.test(first) ? "javascript" : "bash";
    return `\`\`\`${lang}\n${trimmed}\n\`\`\``;
  }
  if (/^<!DOCTYPE\s+html|^<html[\s>]/i.test(first) && /<\/html>\s*$/i.test(trimmed)) {
    return `\`\`\`html\n${trimmed}\n\`\`\``;
  }
  // 3. 多行纯代码（含明确代码声明/语法特征且非中文自然段落）
  const codeStartRe =
    /^(?:import\s+|export\s+|const\s+|let\s+|var\s+|function\s+|async\s+function\s+|class\s+|interface\s+|type\s+|def\s+|from\s+\S+\s+import\s+|package\s+|pub\s+fn\s+|fn\s+|func\s+|#include\s+|SELECT\s+|CREATE\s+TABLE\s+)/;
  if (codeStartRe.test(first)) {
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    const codeLike = nonEmpty.filter((l) =>
      /[{}();=><[\]:]|^\s*(?:\/\/|#|\/\*|\*|import|export|from|return|if|else|for|while|def|class|const|let|var|function|interface|type|public|private|async|await)/.test(
        l
      )
    ).length;
    if (nonEmpty.length >= 2 && codeLike / nonEmpty.length >= 0.65) {
      const lang =
        /^(?:def\s+|from\s+\S+\s+import\s+)/.test(first)
          ? "python"
          : /^(?:SELECT\s+|CREATE\s+TABLE\s+)/i.test(first)
            ? "sql"
            : /^(?:pub\s+fn\s+|fn\s+)/.test(first)
              ? "rust"
              : /^(?:func\s+|package\s+)/.test(first)
                ? "go"
                : "typescript";
      return `\`\`\`${lang}\n${trimmed}\n\`\`\``;
    }
  }
  return src;
}

function parseBlocks(src: string): Block[] {
  return parseLines(normalizeBareCodeBlock(src).replace(/\r\n?/g, "\n").split("\n"));
}

function parseLines(lines: string[], onBoundary?: (line: number, blockCount: number) => void): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // Keep the following (possibly partial) line in the tail. In particular,
      // an unfinished list item may become a continuation across a blank line.
      if (i + 2 < lines.length) onBoundary?.(i + 1, blocks.length);
      i++;
      continue;
    }
    const fence = line.match(FENCE_RE);
    if (fence) {
      const marker = fence[1];
      const body: string[] = [];
      i++;
      let closed = false;
      while (i < lines.length) {
        if (lines[i].trim().startsWith(marker) && lines[i].trim().replace(/[`~]/g, "") === "") {
          closed = true;
          i++;
          break;
        }
        body.push(lines[i]);
        i++;
      }
      blocks.push({ kind: "code", lang: fence[2] || "", content: body.join("\n"), open: !closed });
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1].length, text: heading[2] });
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ kind: "hr" });
      i++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        body.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push({ kind: "quote", text: body.join("\n") });
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const header = splitRow(line);
      const align = splitRow(lines[i + 1]).map((c) =>
        c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : null
      );
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      blocks.push({ kind: "table", header, align, rows });
      continue;
    }
    if (LIST_RE.test(line)) {
      const { block, next } = parseList(lines, i);
      blocks.push(block);
      i = next;
      continue;
    }
    // This branch owns the current line. Some partial markers (e.g. "# ")
    // are not complete headings yet; a continuation check must not leave i
    // unchanged and spin the renderer forever on a valid partial stream.
    const para: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !FENCE_RE.test(lines[i]) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>/.test(lines[i]) &&
      !LIST_RE.test(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    blocks.push({ kind: "para", text: para.join("\n") });
  }
  return blocks;
}

function parseList(lines: string[], start: number): { block: Block; next: number } {
  const first = lines[start].match(LIST_RE)!;
  const baseIndent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items: ListItem[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const m = line.match(LIST_RE);
    if (m && m[1].length === baseIndent && /\d/.test(m[2]) === ordered) {
      let text = m[3];
      let checked: boolean | undefined;
      const task = text.match(/^\[([ xX])\]\s+(.*)$/);
      if (task) {
        checked = task[1].toLowerCase() === "x";
        text = task[2];
      }
      items.push({ text, checked, children: [] });
      i++;
      continue;
    }
    if (!line.trim()) {
      // 空行后若仍是同级 / 更深缩进的列表项则继续，否则结束
      const nextLine = lines[i + 1];
      const nm = nextLine?.match(LIST_RE);
      if (nm && nm[1].length >= baseIndent) {
        i++;
        continue;
      }
      break;
    }
    const indent = line.match(/^(\s*)/)![1].length;
    if (indent > baseIndent && items.length > 0) {
      // 收集更深缩进的子内容，递归解析
      const sub: string[] = [];
      while (i < lines.length) {
        const l = lines[i];
        const ind = l.match(/^(\s*)/)![1].length;
        if (l.trim() && ind <= baseIndent) break;
        if (!l.trim()) {
          const nl = lines[i + 1];
          if (!nl || nl.match(/^(\s*)/)![1].length <= baseIndent) break;
        }
        sub.push(l.slice(Math.min(ind, baseIndent + 2)));
        i++;
      }
      items[items.length - 1].children.push(...parseBlocks(sub.join("\n")));
      continue;
    }
    if (items.length > 0 && !LIST_RE.test(line)) {
      // 懒续行：并入上一项
      items[items.length - 1].text += `\n${line.trim()}`;
      i++;
      continue;
    }
    break;
  }
  const startNum = ordered ? parseInt(first[2], 10) || 1 : 1;
  return { block: { kind: "list", items, ordered, start: startNum }, next: i };
}

const INLINE_RE =
  /(`[^`\n]+`|!\[[^\]\n]*\]\([^)\s]+\)|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\)|(?<![\w*])\*[^*\n]+\*(?!\w)|https?:\/\/[^\s<>()，。）]+)/g;

function renderInline(text: string, keyBase = "i"): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let last = 0;
  let idx = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    const token = m[0];
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const key = `${keyBase}_${idx++}`;
    if (token.startsWith("`")) {
      out.push(
        <code
          key={key}
          className="rounded-[5px] border border-[var(--syn-inline-border)] bg-[var(--syn-inline-bg)] px-[5px] py-[0.5px] font-code text-[0.87em] text-[var(--syn-inline-fg)] [overflow-wrap:anywhere]"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("![")) {
      const im = token.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
      if (im) out.push(<MdImage key={key} alt={im[1]} src={im[2]} />);
      else out.push(token);
    } else if (token.startsWith("**") || token.startsWith("__")) {
      out.push(<strong key={key} className="font-semibold text-fg">{renderInline(token.slice(2, -2), key)}</strong>);
    } else if (token.startsWith("~~")) {
      out.push(<del key={key} className="text-fg-muted">{token.slice(2, -2)}</del>);
    } else if (token.startsWith("[")) {
      const lm = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (lm) out.push(<MdLink key={key} href={lm[2]}>{renderInline(lm[1], key)}</MdLink>);
      else out.push(token);
    } else if (token.startsWith("http")) {
      out.push(<MdLink key={key} href={token}>{token}</MdLink>);
    } else if (token.startsWith("*")) {
      out.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else {
      out.push(token);
    }
    last = at + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function LocalWorkspaceImage({ absPath, alt }: { absPath: string; alt: string }) {
  const { dataUrl, error, load } = useAssetPreview(absPath);
  useEffect(() => {
    void load();
  }, [load]);
  if (dataUrl) {
    return (
      <figure className="my-2 inline-block max-w-full">
        <img src={dataUrl} alt={alt} className="max-h-[420px] max-w-full rounded-xl border border-line/70 object-contain" />
        {alt && <figcaption className="mt-1 text-center text-[11.5px] text-fg-muted">{alt}</figcaption>}
      </figure>
    );
  }
  if (error) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-line bg-subtle px-2 py-0.5 text-xs text-fg-muted">
        图片无法加载：{alt || absPath}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-md bg-subtle px-2 py-0.5 text-xs text-fg-faint">
      正在加载图片…
    </span>
  );
}

function MdImage({ alt, src }: { alt: string; src: string }) {
  const docCtx = React.useContext(MarkdownDocumentContext);
  const cleanSrc = src.trim();
  if (/^(?:https?:\/\/|data:image\/)/i.test(cleanSrc)) {
    return (
      <figure className="my-2 inline-block max-w-full">
        <img
          src={cleanSrc}
          alt={alt}
          loading="lazy"
          referrerPolicy="no-referrer"
          className="max-h-[420px] max-w-full rounded-xl border border-line/70 object-contain"
        />
        {alt && <figcaption className="mt-1 text-center text-[11.5px] text-fg-muted">{alt}</figcaption>}
      </figure>
    );
  }
  if (docCtx?.basePath) {
    const abs = resolveRelativeWorkspacePath(docCtx.basePath, cleanSrc);
    if (abs) return <LocalWorkspaceImage absPath={abs} alt={alt} />;
  }
  return (
    <span className="inline-flex items-center rounded-md border border-line/70 bg-subtle px-2 py-0.5 font-code text-xs text-fg-muted">
      {alt || cleanSrc}
    </span>
  );
}

// Only an answer with verified, turn-local files provides a handler.
export const ArtifactLinks = React.createContext<((id: string, label: React.ReactNode) => React.ReactNode) | null>(null);

function MdLink({ href, children }: { href: string; children: React.ReactNode }) {
  const renderArtifact = React.useContext(ArtifactLinks);
  const docCtx = React.useContext(MarkdownDocumentContext);
  if (href.startsWith("artifact:")) return <>{renderArtifact?.(href.slice("artifact:".length), children) ?? children}</>;
  const isAnchor = href.startsWith("#");
  const relativeAbs = !isAnchor && docCtx?.basePath ? resolveRelativeWorkspacePath(docCtx.basePath, href) : null;
  return (
    <a
      href={href}
      className="text-blue underline decoration-blue/30 underline-offset-2 hover:decoration-blue"
      onClick={(e) => {
        e.preventDefault();
        if (isAnchor) {
          const slug = decodeURIComponent(href.slice(1)).trim();
          if (!slug) return;
          const byId = document.getElementById(slug);
          const target = byId ?? document.querySelector(`[data-heading-slug="${CSS.escape(slugifyHeading(slug))}"]`);
          target?.scrollIntoView({ behavior: "smooth", block: "start" });
          return;
        }
        if (/^https?:\/\//.test(href)) {
          void openSmartUrl(href).catch(() => window.open(href, "_blank"));
          return;
        }
        if (relativeAbs && docCtx?.onOpenRelativePath) {
          docCtx.onOpenRelativePath(relativeAbs);
        }
      }}
    >
      {children}
    </a>
  );
}

function withBreaks(text: string, keyBase: string): React.ReactNode[] {
  return text.split("\n").flatMap((line, j) => (j === 0 ? renderInline(line, `${keyBase}_${j}`) : [<br key={`${keyBase}_br${j}`} />, ...renderInline(line, `${keyBase}_${j}`)]));
}

async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 某些桌面 webview 场景下 clipboard API 受限，降级到 execCommand
  }
  const previous = document.activeElement;
  const el = document.createElement("textarea");
  try {
    el.value = text;
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.focus({ preventScroll: true });
    el.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    el.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}

export function CopyButton({ text, className = "", label, title = "复制" }: { text: string; className?: string; label?: string; title?: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useLayoutEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className={`inline-flex items-center gap-1 rounded-md text-fg-faint transition-colors hover:bg-hover hover:text-fg ${className}`}
      title={copied ? "已复制" : title}
      aria-label={title}
      onClick={(e) => {
        e.stopPropagation();
        void writeClipboardText(text).then((ok) => {
          window.clearTimeout(timer.current);
          setCopied(ok);
          setFailed(!ok);
          timer.current = window.setTimeout(() => { setCopied(false); setFailed(false); }, ok ? 1400 : 4500);
        });
      }}
    >
      {copied ? <Check size={13} className="text-green" /> : <Copy size={13} />}
      {failed ? <span role="alert" className="text-xs text-red">复制失败，请选中文字手动复制</span>
        : label && <span aria-live="polite" className="text-[11.5px]">{copied ? "已复制" : label}</span>}
    </button>
  );
}

// Keep every character selectable from the start. Only the decoration is
// staged so a large fence doesn't mount thousands of spans in a single frame.
const TOKEN_BATCH = 384;
const TokenGroup = React.memo(function TokenGroup({ tokens }: { tokens: SyntaxToken[] }) {
  return <>{tokens.map((tok, index) => tok.kind === "plain"
    ? tok.text
    : <span key={index} className={SYNTAX_TOKEN_CLASS[tok.kind]}>{tok.text}</span>)}</>;
});

function HighlightedCode({ tokens }: { tokens: SyntaxToken[] }) {
  const groups = useMemo(() => {
    const parts = [];
    for (let i = 0; i < tokens.length; i += TOKEN_BATCH) {
      const slice = tokens.slice(i, i + TOKEN_BATCH);
      parts.push({ tokens: slice, text: slice.map(token => token.text).join("") });
    }
    return parts;
  }, [tokens]);
  const [visible, setVisible] = useState(1);
  React.useEffect(() => {
    if (visible >= groups.length) return;
    const frame = requestAnimationFrame(() => setVisible(visible + 1));
    return () => cancelAnimationFrame(frame);
  }, [groups, visible]);
  return <>{groups.map((group, index) => index < visible
    ? <TokenGroup key={index} tokens={group.tokens} />
    : group.text)}</>;
}

function readAppTheme(override?: "light" | "dark"): "light" | "dark" {
  if (override) return override;
  if (typeof document !== "undefined" && document.documentElement.dataset.theme === "dark") return "dark";
  return "light";
}

function inferCodeTitle(kind: PreviewKind, content: string, lang: string): string {
  if (kind === "html") {
    const titleMatch = content.match(/<title[^>]*>([^<]{1,64})<\/title>/i);
    if (titleMatch?.[1]?.trim()) return titleMatch[1].trim();
  }
  return `${previewKindLabel(kind)}${lang ? ` (${lang.toLowerCase()})` : ""}`;
}

const CodeBlock = React.memo(function CodeBlock({ lang, content, open, streaming }: {
  lang: string; content: string; open: boolean; streaming: boolean;
}) {
  const docCtx = React.useContext(MarkdownDocumentContext);
  // An unfinished fence grows every frame. Keep one text node until the fence
  // closes, then tokenize once. Even an unclosed final reply gets highlighting.
  const plain = open && streaming;
  const previewKind = !plain ? detectCodeBlockPreviewKind(lang, content) : null;
  const defaultPreview = previewKind === "mermaid" && (docCtx?.autoPreviewMermaid ?? true);
  const [mode, setMode] = useState<"code" | "preview">(() => (defaultPreview ? "preview" : "code"));
  const tokens = useMemo(() => (plain || mode === "preview") ? null : highlightCode(content, lang), [content, lang, plain, mode]);
  const theme = readAppTheme(docCtx?.theme);

  const openInRightPreview = () => {
    if (!previewKind) return;
    usePreviewStore.getState().openPreview({
      title: inferCodeTitle(previewKind, content, lang),
      kind: previewKind,
      content,
      language: lang || previewKind,
      source: "codeblock",
      initialMode: "preview"
    });
  };

  return (
    <div className="group/code overflow-hidden rounded-xl border border-line/70 bg-subtle/90">
      <div className="flex h-8 items-center justify-between gap-2 border-b border-line/50 bg-subtle px-3 pr-2 font-code text-[11px] text-fg-faint">
        <span className="truncate lowercase">{lang || "code"}</span>
        <div className="flex shrink-0 items-center gap-1">
          {previewKind && (
            <>
              <div role="tablist" aria-label="代码块视图切换" className="inline-flex items-center rounded-md bg-surface/80 p-0.5 font-sans">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "code"}
                  onClick={() => setMode("code")}
                  className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors ${
                    mode === "code" ? "bg-active font-medium text-fg" : "text-fg-muted hover:text-fg"
                  }`}
                >
                  <Code2 size={11} />
                  代码
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "preview"}
                  onClick={() => setMode("preview")}
                  className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors ${
                    mode === "preview" ? "bg-active font-medium text-fg" : "text-fg-muted hover:text-fg"
                  }`}
                >
                  <Eye size={11} />
                  预览
                </button>
              </div>
              <button
                type="button"
                title="在右侧预览面板打开（支持分屏、视口切换与批注修改）"
                onClick={openInRightPreview}
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 font-sans text-[11px] text-fg-muted transition-colors hover:bg-hover hover:text-fg"
              >
                <PanelRightOpen size={12} />
                <span className="hidden sm:inline">右侧预览</span>
              </button>
            </>
          )}
          {content.trim().length > 0 && (
            <CopyButton
              text={content}
              className="h-6 px-2 font-sans text-fg-muted opacity-80 hover:opacity-100"
              label={open ? "复制片段" : "复制代码"}
            />
          )}
        </div>
      </div>

      {mode === "preview" && previewKind ? (
        <div className="bg-surface">
          {previewKind === "html" && (
            <HtmlSandboxFrame html={content} title={inferCodeTitle(previewKind, content, lang)} theme={theme} autoHeight />
          )}
          {previewKind === "svg" && <SvgPreviewView source={content} title={inferCodeTitle(previewKind, content, lang)} compact />}
          {previewKind === "mermaid" && <MermaidView source={content} theme={theme} compact />}
          {previewKind === "table" && (
            <TablePreviewView source={content} delimiter={isTsvSource(undefined, lang, content) ? "\t" : ","} compact />
          )}
        </div>
      ) : (
        <pre className="m-0 overflow-x-auto px-3.5 py-2.5 font-code text-[12px] leading-[1.68] text-fg">
          <code>{tokens === null ? content : <HighlightedCode tokens={tokens} />}</code>
        </pre>
      )}
    </div>
  );
});

const CALLOUT_STYLE: Record<string, { label: string; border: string; bg: string; text: string; Icon: typeof Info }> = {
  NOTE: { label: "备注", border: "border-blue/50", bg: "bg-blue/5", text: "text-blue", Icon: Info },
  TIP: { label: "提示", border: "border-green/50", bg: "bg-green/5", text: "text-green", Icon: Lightbulb },
  IMPORTANT: { label: "重要", border: "border-purple-500/50", bg: "bg-purple-500/5", text: "text-purple-500", Icon: AlertCircle },
  WARNING: { label: "注意", border: "border-amber/60", bg: "bg-amber-bg/70", text: "text-amber", Icon: AlertTriangle },
  CAUTION: { label: "警告", border: "border-red/60", bg: "bg-red-bg/70", text: "text-red", Icon: ShieldAlert }
};

const WIDE_CHAR_RE = /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/;

/** 估算行内 Markdown 的显示宽度（半宽字符计 1，全角计 2），只用于分配表格列宽。 */
function visualWidth(text: string): number {
  const plain = text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`~]/g, "");
  let width = 0;
  for (const ch of plain) width += WIDE_CHAR_RE.test(ch) ? 2 : 1;
  return width;
}

/**
 * 表格列宽：短列按内容给足最小宽度，最宽的一列占满剩余空间。
 * 容器比 minWidth 窄时由外层 overflow-x-auto 横向滚动，避免「结论」这类短列被压成一字一行。
 */
function tableLayout(header: string[], rows: string[][]): { columns: Array<number | null>; minWidth: number } {
  const natural = header.map((h, j) => {
    const widths = [visualWidth(h), ...rows.map((row) => visualWidth(row[j] ?? ""))];
    const px = Math.max(...widths) * 6.4 + 28; // 12.5px 正文字号：半宽字符约 6.4px，另加左右内边距
    return Math.round(Math.min(300, Math.max(84, px)));
  });
  // 多列表格（4 列以上且都偏长）不至于把最小宽度撑得过宽，必要时整体按比例压缩。
  const total = natural.reduce((a, b) => a + b, 0);
  if (total > 1200) {
    const scale = 1200 / total;
    for (let j = 0; j < natural.length; j++) natural[j] = Math.max(72, Math.round(natural[j] * scale));
  }
  const widest = natural.reduce((best, w, j) => (w > natural[best] ? j : best), 0);
  return {
    columns: natural.map((w, j) => (j === widest ? null : w)),
    minWidth: natural.reduce((a, b) => a + b, 0)
  };
}

function renderBlocks(
  blocks: Block[],
  keyBase: string,
  offset = 0,
  streaming = false,
  headingCounts?: Map<string, number>
): React.ReactNode[] {
  return blocks.map((block, idx) => {
    const key = `${keyBase}_${offset + idx}`;
    switch (block.kind) {
      case "code":
        return <CodeBlock key={key} lang={block.lang} content={block.content} open={block.open} streaming={streaming} />;
      case "heading": {
        // Codex 式层级：正文 14px，H1 仅作模板兼容（答案契约从 ## 起）
        const cls =
          block.level === 1
            ? "mt-3 text-[18px] font-semibold"
            : block.level === 2
              ? "mt-3 text-[16px] font-semibold"
              : block.level === 3
                ? "mt-2 text-[14.5px] font-semibold"
                : "mt-2 text-[13.5px] font-semibold";
        const slug = slugifyHeading(block.text);
        let headingId: string | undefined;
        if (!streaming && headingCounts) {
          const seen = (headingCounts.get(slug) ?? 0) + 1;
          headingCounts.set(slug, seen);
          headingId = seen === 1 ? slug : `${slug}-${seen}`;
        }
        return (
          <div key={key} id={headingId} data-heading-slug={slug} className={`${cls} scroll-mt-4 leading-snug text-fg`}>
            {renderInline(block.text, key)}
          </div>
        );
      }
      case "hr":
        return <hr key={key} className="my-1 border-0 border-t border-line" />;
      case "quote": {
        const quoteLines = block.text.split("\n");
        const calloutMatch = quoteLines[0]?.trim().match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
        if (calloutMatch) {
          const kind = calloutMatch[1].toUpperCase();
          const style = CALLOUT_STYLE[kind];
          const Icon = style.Icon;
          const rest = [calloutMatch[2], ...quoteLines.slice(1)].join("\n").trim();
          return (
            <div key={key} className={`rounded-r-xl border-l-[3px] px-3.5 py-2.5 ${style.border} ${style.bg}`}>
              <div className={`mb-1 flex items-center gap-1.5 text-xs font-semibold ${style.text}`}>
                <Icon size={13} aria-hidden />
                <span>{style.label}</span>
              </div>
              {rest && <div className="flex flex-col gap-2 text-fg">{renderBlocks(parseBlocks(rest), key, 0, streaming)}</div>}
            </div>
          );
        }
        // 左侧竖线式引用（Codex / GitHub 观感），不用色块包裹
        return (
          <blockquote key={key} className="m-0 border-l-2 border-line pl-3 text-fg-muted">
            <div className="flex flex-col gap-2">{renderBlocks(parseBlocks(block.text), key, 0, streaming)}</div>
          </blockquote>
        );
      }
      case "table": {
        const layout = tableLayout(block.header, block.rows);
        return (
          <div key={key} className="overflow-x-auto">
            <table className="w-full table-fixed border-collapse text-[12.5px] leading-[1.6]" style={{ minWidth: layout.minWidth }}>
              <colgroup>
                {layout.columns.map((w, j) => (
                  <col key={j} style={w === null ? undefined : { width: w }} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  {block.header.map((h, j) => (
                    <th key={j} className="border-b border-line px-3 py-2 align-top font-semibold text-fg" style={{ textAlign: block.align[j] ?? "left", overflowWrap: "anywhere" }}>
                      {renderInline(h, `${key}_h${j}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r} className="border-b border-line/60 last:border-0">
                    {block.header.map((_, j) => (
                      <td key={j} className="px-3 py-2 align-top text-fg" style={{ textAlign: block.align[j] ?? "left", overflowWrap: "anywhere" }}>
                        {renderInline(row[j] ?? "", `${key}_${r}_${j}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case "list": {
        const ListTag = block.ordered ? "ol" : "ul";
        const isTaskList = block.items.some((it) => it.checked !== undefined);
        return (
          <ListTag
            key={key}
            start={block.ordered ? block.start : undefined}
            className={`m-0 flex flex-col gap-1 ${isTaskList ? "list-none pl-0.5" : block.ordered ? "list-decimal pl-5" : "list-disc pl-5"} marker:text-fg-faint`}
          >
            {block.items.map((item, j) => (
              <li key={j} className="pl-0.5">
                {item.checked !== undefined ? (
                  <span className="inline-flex items-start gap-2">
                    <span
                      className={`mt-[3px] flex h-[14px] w-[14px] shrink-0 items-center justify-center rounded-[4px] border ${
                        item.checked ? "border-green bg-green text-white" : "border-line-strong"
                      }`}
                    >
                      {item.checked && <Check size={10} strokeWidth={3} />}
                    </span>
                    <span className={item.checked ? "text-fg-muted line-through" : ""}>{withBreaks(item.text, `${key}_${j}`)}</span>
                  </span>
                ) : (
                  withBreaks(item.text, `${key}_${j}`)
                )}
                {item.children.length > 0 && <div className="mt-1 flex flex-col gap-1">{renderBlocks(item.children, `${key}_${j}c`, 0, streaming)}</div>}
              </li>
            ))}
          </ListTag>
        );
      }
      case "para":
        return (
          <p key={key} className="m-0">
            {withBreaks(block.text, key)}
          </p>
        );
    }
  });
}

interface StreamMarkdown {
  source: string;
  offset: number;
  prefix: React.ReactNode[];
  content: React.ReactNode[];
}

/** Format complete blocks once; later chunks can only reinterpret the live tail.
 * Whole-reply heuristics (e.g. recognizing bare JSON/HTML) still run at completion. */
function streamMarkdown(source: string, previous: StreamMarkdown | null): StreamMarkdown {
  if (previous?.source === source) return previous;
  const append = previous && source.startsWith(previous.source);
  const offset = append ? previous.offset : 0;
  const prefix = append ? previous.prefix : [];
  const tail = source.slice(offset);
  const lines = tail.replace(/\r\n?/g, "\n").split("\n");
  let boundaryLine = 0;
  let boundaryBlock = 0;
  const blocks = parseLines(lines, (line, blockCount) => {
    boundaryLine = line;
    boundaryBlock = blockCount;
  });
  const rendered = renderBlocks(blocks, "md", prefix.length, true);
  // Use original source offsets. A CRLF split across chunks never becomes a
  // cached boundary, because parseLines requires a complete following line.
  let sealedChars = 0;
  if (boundaryLine) {
    const lineBreak = /\r\n?|\n/g;
    for (let i = 0; i < boundaryLine; i++) {
      if (!lineBreak.exec(tail)) break;
      sealedChars = lineBreak.lastIndex;
    }
  }
  return {
    source,
    offset: offset + sealedChars,
    prefix: boundaryBlock ? prefix.concat(rendered.slice(0, boundaryBlock)) : prefix,
    content: prefix.concat(rendered)
  };
}

interface MarkdownProps {
  text: string;
  className?: string;
  trailing?: React.ReactNode;
  streaming?: boolean;
}

function MarkdownView({ text, className = "", trailing, streaming = false }: MarkdownProps) {
  const visibleText = useMemo(() => stripTurnFollowUpBlock(text, streaming), [text, streaming]);
  const last = useRef<StreamMarkdown | null>(null);
  const frame = useMemo(() => streaming ? streamMarkdown(visibleText, last.current) : null, [visibleText, streaming]);
  useLayoutEffect(() => { last.current = frame; }, [frame]);
  const content = useMemo(
    () => frame?.content ?? renderBlocks(parseBlocks(visibleText), "md", 0, false, new Map()),
    [frame, visibleText]
  );
  return (
    <div className={`flex min-w-0 flex-col gap-2.5 break-words ${className}`}>
      {content}
      {trailing}
    </div>
  );
}

/**
 * 群聊流式更新会让父组件反复重渲染；text 未变的历史消息不应重新解析 Markdown 再 diff 一遍 DOM。
 * trailing 只在流式光标出现/消失时变化，按「有无」比较即可。
 */
export const Markdown = React.memo(
  MarkdownView,
  (prev, next) =>
    prev.text === next.text &&
    prev.className === next.className &&
    prev.streaming === next.streaming &&
    Boolean(prev.trailing) === Boolean(next.trailing)
);

export const __test = { parseBlocks, streamMarkdown };
