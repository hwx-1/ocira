import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { stripTurnFollowUpBlock } from "@myagent/protocol-sdk";
import { Check, Copy } from "lucide-react";
import { openSmartUrl } from "../../lib/browser";
import { highlightCode, SYNTAX_TOKEN_CLASS, type SyntaxToken } from "../../lib/code-highlight";

/**
 * 轻量 Markdown 渲染（零依赖，流式安全）：
 * 围栏代码块（带语言标签与复制）、标题、引用、分隔线、表格、有序 / 无序 / 任务列表（支持缩进嵌套），
 * 行内代码、粗体、斜体、删除线、链接。未闭合的代码围栏（流式输出中途）按代码块渲染，避免闪烁。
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

const INLINE_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\)|(?<![\w*])\*[^*\n]+\*(?!\w)|https?:\/\/[^\s<>()，。）]+)/g;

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
          className="rounded-[5px] border border-[var(--syn-inline-border)] bg-[var(--syn-inline-bg)] px-[5px] py-[0.5px] font-code text-[0.87em] text-[var(--syn-inline-fg)]"
        >
          {token.slice(1, -1)}
        </code>
      );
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

// Only an answer with verified, turn-local files provides a handler.
export const ArtifactLinks = React.createContext<((id: string, label: React.ReactNode) => React.ReactNode) | null>(null);

function MdLink({ href, children }: { href: string; children: React.ReactNode }) {
  const renderArtifact = React.useContext(ArtifactLinks);
  if (href.startsWith("artifact:")) return <>{renderArtifact?.(href.slice("artifact:".length), children) ?? children}</>;
  return (
    <a
      href={href}
      className="text-blue underline decoration-blue/30 underline-offset-2 hover:decoration-blue"
      onClick={(e) => {
        e.preventDefault();
        if (/^https?:\/\//.test(href)) void openSmartUrl(href).catch(() => window.open(href, "_blank"));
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

const CodeBlock = React.memo(function CodeBlock({ lang, content, open, streaming }: {
  lang: string; content: string; open: boolean; streaming: boolean;
}) {
  // An unfinished fence grows every frame. Keep one text node until the fence
  // closes, then tokenize once. Even an unclosed final reply gets highlighting.
  const plain = open && streaming;
  const tokens = useMemo(() => plain ? null : highlightCode(content, lang), [content, lang, plain]);
  return (
    <div className="group/code overflow-hidden rounded-xl border border-line/70 bg-subtle/90">
      <div className="flex h-8 items-center justify-between border-b border-line/50 bg-subtle px-3.5 pr-2 font-code text-[11px] text-fg-faint">
        <span className="lowercase">{lang || "code"}</span>
        {content.trim().length > 0 && (
          <CopyButton
            text={content}
            className="h-6 px-2 text-fg-muted opacity-80 hover:opacity-100"
            label={open ? "复制片段" : "复制代码"}
          />
        )}
      </div>
      <pre className="m-0 overflow-x-auto px-3.5 py-2.5 font-code text-[12px] leading-[1.68] text-fg">
        <code>{tokens === null ? content : <HighlightedCode tokens={tokens} />}</code>
      </pre>
    </div>
  );
});

function renderBlocks(blocks: Block[], keyBase: string, offset = 0, streaming = false): React.ReactNode[] {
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
        return <div key={key} className={`${cls} leading-snug text-fg`}>{renderInline(block.text, key)}</div>;
      }
      case "hr":
        return <hr key={key} className="my-1 border-0 border-t border-line" />;
      case "quote":
        // 左侧竖线式引用（Codex / GitHub 观感），不用色块包裹
        return (
          <blockquote key={key} className="m-0 border-l-2 border-line pl-3 text-fg-muted">
            <div className="flex flex-col gap-2">{renderBlocks(parseBlocks(block.text), key, 0, streaming)}</div>
          </blockquote>
        );
      case "table":
        return (
          <div key={key} className="overflow-x-auto">
            <table className="w-full border-collapse text-[12.5px]">
              <thead>
                <tr>
                  {block.header.map((h, j) => (
                    <th key={j} className="border-b border-line px-3 py-1.5 font-semibold text-fg" style={{ textAlign: block.align[j] ?? "left" }}>
                      {renderInline(h, `${key}_h${j}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r} className="border-b border-line/60 last:border-0">
                    {block.header.map((_, j) => (
                      <td key={j} className="px-3 py-1.5 align-top text-fg" style={{ textAlign: block.align[j] ?? "left" }}>
                        {renderInline(row[j] ?? "", `${key}_${r}_${j}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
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
  const content = useMemo(() => frame?.content ?? renderBlocks(parseBlocks(visibleText), "md"), [frame, visibleText]);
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
