import React, { useMemo, useState } from "react";
import { Check, Copy } from "lucide-react";
import { openExternal } from "../../lib/cloud-client";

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

function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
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
    const para: string[] = [];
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
        <code key={key} className="rounded-[5px] bg-active px-[5px] py-[1px] font-code text-[0.88em] text-fg">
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

function MdLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      className="text-blue underline decoration-blue/30 underline-offset-2 hover:decoration-blue"
      onClick={(e) => {
        e.preventDefault();
        if (/^https?:\/\//.test(href)) void openExternal(href).catch(() => window.open(href, "_blank"));
      }}
    >
      {children}
    </a>
  );
}

function withBreaks(text: string, keyBase: string): React.ReactNode[] {
  return text.split("\n").flatMap((line, j) => (j === 0 ? renderInline(line, `${keyBase}_${j}`) : [<br key={`${keyBase}_br${j}`} />, ...renderInline(line, `${keyBase}_${j}`)]));
}

export function CopyButton({ text, className = "", label }: { text: string; className?: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={`inline-flex items-center gap-1 rounded-md text-fg-faint transition-colors hover:bg-hover hover:text-fg ${className}`}
      title={copied ? "已复制" : "复制"}
      aria-label="复制"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1400);
        });
      }}
    >
      {copied ? <Check size={13} className="text-green" /> : <Copy size={13} />}
      {label && <span className="text-[11.5px]">{copied ? "已复制" : label}</span>}
    </button>
  );
}

function CodeBlock({ lang, content, open }: { lang: string; content: string; open: boolean }) {
  return (
    <div className="group/code overflow-hidden rounded-[10px] border border-line bg-subtle">
      <div className="flex h-7 items-center justify-between border-b border-line/70 pr-1 pl-3 font-code text-[11px] text-fg-faint">
        <span>{lang || "text"}</span>
        {!open && <CopyButton text={content} className="h-6 px-1.5 opacity-0 group-hover/code:opacity-100 focus:opacity-100" label="复制" />}
      </div>
      <pre className="m-0 overflow-x-auto p-3 font-code text-[12px] leading-[1.6] text-fg">
        <code>{content}</code>
      </pre>
    </div>
  );
}

function renderBlocks(blocks: Block[], keyBase: string): React.ReactNode[] {
  return blocks.map((block, idx) => {
    const key = `${keyBase}_${idx}`;
    switch (block.kind) {
      case "code":
        return <CodeBlock key={key} lang={block.lang} content={block.content} open={block.open} />;
      case "heading": {
        const cls =
          block.level === 1
            ? "mt-2 text-[17px] font-semibold"
            : block.level === 2
              ? "mt-2 text-[15.5px] font-semibold"
              : block.level === 3
                ? "mt-1 text-[14px] font-semibold"
                : "mt-1 text-[13.5px] font-semibold";
        return <div key={key} className={`${cls} leading-snug text-fg`}>{renderInline(block.text, key)}</div>;
      }
      case "hr":
        return <hr key={key} className="my-1 border-0 border-t border-line" />;
      case "quote":
        return (
          <blockquote key={key} className="m-0 border-l-[3px] border-line-strong pl-3 text-fg-muted">
            <div className="flex flex-col gap-2">{renderBlocks(parseBlocks(block.text), key)}</div>
          </blockquote>
        );
      case "table":
        return (
          <div key={key} className="overflow-x-auto rounded-[10px] border border-line">
            <table className="w-full border-collapse text-[12.5px]">
              <thead className="bg-subtle">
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
                {item.children.length > 0 && <div className="mt-1 flex flex-col gap-1">{renderBlocks(item.children, `${key}_${j}c`)}</div>}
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

export function Markdown({ text, className = "", trailing }: { text: string; className?: string; trailing?: React.ReactNode }) {
  const blocks = useMemo(() => parseBlocks(text), [text]);
  return (
    <div className={`flex min-w-0 flex-col gap-2.5 break-words ${className}`}>
      {renderBlocks(blocks, "md")}
      {trailing}
    </div>
  );
}

export const __test = { parseBlocks };
