import React, { useEffect, useMemo, useRef, useState } from "react";
import { DropdownMenu as Menu } from "radix-ui";
import { Check, ChevronDown, ChevronRight, ChevronsUpDown, Copy, Ellipsis, FileCode2, Loader2, MessageSquarePlus, Minus, Plus, Trash2 } from "lucide-react";
import type { GitFileChange, GitFileDiffResult } from "@myagent/protocol-sdk";
import { ChangeCounts } from "../../lib/file-icons";
import { SYNTAX_TOKEN_CLASS, highlightCode, inferHighlightLangFromPath } from "../../lib/code-highlight";
import { exceedsDiffBudget, type ReviewNote } from "../../lib/unified-diff";
import { fileBaseName } from "./change-file-tree";
import { MenuItem, MenuPanel, type DiffViewPrefs } from "./ReviewControls";
import { reviewLines, type Line, type Match } from "./review-lines";

export type FileAction = "git.stage" | "git.unstage" | "git.discard";
export type FileReader = (path: string) => Promise<GitFileDiffResult>;

export function useFileDiff(read: FileReader, path: string | null, active: boolean) {
  const [state, set] = useState<{ reader?: FileReader; path?: string; data?: GitFileDiffResult; error?: string }>({});
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!active || !path) return;
    let cancelled = false;
    read(path).then(data => { if (!cancelled) set({ path, reader: read, data }); })
      .catch(err => { if (!cancelled) set({ path, reader: read, error: err instanceof Error ? err.message : String(err) }); });
    return () => { cancelled = true; };
  }, [active, read, path, retry]);
  const current = state.reader === read && state.path === path;
  return { data: current ? state.data : undefined, error: current ? state.error : undefined,
    retry: () => { set({}); setRetry(v => v + 1); } };
}

function ColoredCode({ text, lang, query, cursor }: { text: string; lang: string; query: string; cursor?: number }) {
  if (query && text.toLowerCase().includes(query.toLowerCase())) {
    const nodes: React.ReactNode[] = [];
    let start = 0;
    const lower = text.toLowerCase();
    const needle = query.toLowerCase();
    for (let i = lower.indexOf(needle); i !== -1 && nodes.length < 2000; i = lower.indexOf(needle, start)) {
      nodes.push(text.slice(start, i), <mark key={i} data-current={cursor === i}>{text.slice(i, i + query.length)}</mark>);
      start = i + query.length;
    }
    return <>{nodes}{text.slice(start)}</>;
  }
  if (text.length > 3000) return <>{text}</>;
  return <>{highlightCode(text, lang).map((token, i) => token.kind === "plain" ? token.text :
    <span key={i} className={SYNTAX_TOKEN_CLASS[token.kind]}>{token.text}</span>)}</>;
}

function noteAt(path: string, line: Line): ReviewNote {
  const side = line.kind === "del" ? "old" : "new";
  const n = (side === "old" ? line.oldLine : line.newLine)!;
  return { key: [path, side, n + "-" + n].join(":"), file: path, line: n, side, code: line.text, text: "" };
}

interface Props {
  file: GitFileChange;
  read: FileReader;
  active: boolean;
  prefs: DiffViewPrefs;
  query: string;
  match?: Match;
  selected: boolean;
  viewed: boolean;
  folded: boolean;
  duplicate: boolean;
  notes: ReviewNote[];
  canComment: boolean;
  canStage: boolean;
  canUnstage: boolean;
  canDiscard: boolean;
  busy: boolean;
  toggleFold: () => void;
  toggleViewed: () => void;
  onFocus: () => void;
  onOpen?: () => void;
  onComment: (note: ReviewNote) => void;
  onOperate: (method: FileAction, version?: string) => void;
  onCopy: () => void;
}

export function ReviewFile(props: Props) {
  const { file, active, folded, notes, prefs, match } = props;
  const article = useRef<HTMLElement>(null);
  const [near, setNear] = useState(false);
  const [visible, setVisible] = useState(240);
  const [expanded, setExpanded] = useState<Record<number, number>>({});
  useEffect(() => {
    const el = article.current;
    if (!el || !active || folded) return;
    if (typeof IntersectionObserver === "undefined") { setNear(true); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setNear(true); observer.disconnect(); }
    }, { rootMargin: "420px 0px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, [active, folded]);
  const { data, error, retry } = useFileDiff(props.read, file.path, active && !folded && (near || props.selected || !!match));
  const lines = useMemo(() => data ? reviewLines(data, prefs.ignoreWhitespace) : [], [data, prefs.ignoreWhitespace]);
  const contents = useMemo(() => Object.keys(expanded).length && data ? data.newText.split(/\r?\n/) : [], [data, expanded]);
  const lang = inferHighlightLangFromPath(file.path);
  const max = Math.max(visible, (match?.row ?? -1) + 1);
  const editable = props.canStage || props.canUnstage || props.canDiscard;
  useEffect(() => {
    if (!match || !data || folded) return;
    const handle = requestAnimationFrame(() =>
      article.current?.querySelector("mark[data-current=true]")?.scrollIntoView({ block: "center", inline: "nearest" }));
    return () => cancelAnimationFrame(handle);
  }, [match, data, folded]);
  const row = (line: Line, i: number) => {
    const note = noteAt(file.path, line);
    const existing = notes.find(n => n.key === note.key);
    const sign = line.kind === "add" ? "+" : line.kind === "del" ? "−" : "";
    return <React.Fragment key={i}>
      <div className="rv-line" data-kind={line.kind}>
        <button className="rv-ln" type="button" title={props.canComment ? "在第 " + note.line + " 行添加批注" : undefined}
          disabled={!props.canComment} onClick={() => props.onComment(existing ?? note)}>
          {note.line}<span>{sign}</span>
        </button>
        <code><ColoredCode text={line.text} lang={lang} query={i >= 0 ? props.query : ""} cursor={match?.row === i ? match.offset : undefined} /></code>
      </div>
      {existing && <button type="button" className="rv-comment" onClick={() => props.onComment(existing)}>
        <MessageSquarePlus size={14} />{existing.text}
      </button>}
    </React.Fragment>;
  };

  return <article ref={article} data-review-path={file.path} onPointerDown={props.onFocus} className="rv-file">
    <header>
      <button type="button" className="rv-file-name" aria-expanded={!folded} title={file.oldPath ? file.oldPath + " → " + file.path : file.path}
        onClick={props.toggleFold}>
        {folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
        <span>{props.duplicate ? file.path : fileBaseName(file.path)}</span>
      </button>
      {file.conflict && <span className="text-red">冲突</span>}
      {file.binary ? <span>二进制</span> : <ChangeCounts additions={file.additions ?? 0} deletions={file.deletions ?? 0} />}
      <button type="button" role="checkbox" aria-checked={props.viewed} aria-label={"已审阅 " + file.path}
        title={props.viewed ? "撤销已审阅" : "标为已审阅"} onClick={props.toggleViewed} className="rv-icon">
        <span className="rv-tick">{props.viewed && <Check size={12} strokeWidth={2.5} />}</span>
      </button>
      <Menu.Root modal={false}>
        <Menu.Trigger className="rv-icon" aria-label={"文件操作 " + file.path}><Ellipsis size={17} /></Menu.Trigger>
        <MenuPanel label="文件操作">
          {props.onOpen && <MenuItem icon={FileCode2} onSelect={props.onOpen}>在新标签中打开</MenuItem>}
          <MenuItem icon={Copy} onSelect={props.onCopy}>复制文件路径</MenuItem>
          {props.canComment && lines.length > 0 && <MenuItem icon={MessageSquarePlus} onSelect={() => {
            const line = lines.find(l => l.kind === "add" || l.kind === "del") ?? lines.find(l => l.kind === "ctx");
            if (line) props.onComment(noteAt(file.path, line));
          }}>添加行批注</MenuItem>}
          {editable && <Menu.Separator />}
          {props.canStage && <MenuItem icon={Plus} disabled={props.busy} onSelect={() => props.onOperate("git.stage")}>暂存文件</MenuItem>}
          {props.canUnstage && <MenuItem icon={Minus} disabled={props.busy} onSelect={() => props.onOperate("git.unstage")}>取消暂存</MenuItem>}
          {props.canDiscard && <MenuItem danger icon={Trash2} disabled={props.busy || !data?.discardVersion}
            onSelect={() => props.onOperate("git.discard", data?.discardVersion)}>
            {data?.discardVersion ? "丢弃改动…" : !data && !error ? "载入差异后可丢弃" : "无法核对版本，不能丢弃"}</MenuItem>}
        </MenuPanel>
      </Menu.Root>
    </header>
    {!folded && (error ? <div className="rv-explain">{error} <button onClick={retry}>重试</button></div> :
      !data ? <div className="rv-skeleton" style={{ height: Math.min(320, 70 + ((file.additions ?? 0) + (file.deletions ?? 0)) * 23) }}>
        {near && <Loader2 className="animate-spin" size={16} />}</div> :
      data.binary || data.truncated || !lines.length ? <div className="rv-explain">
        {data.binary ? "二进制文件，无法显示行级差异" : data.truncated || exceedsDiffBudget(data.patch) ? "文件过大，请在编辑器中查看" :
          file.oldPath ? file.oldPath + " → " + file.path : !data.newText && !data.oldText ? "空文件" : "文件内容相同，仅状态或属性发生变化"}
      </div> :
      <div className="rv-patch" data-wrap={prefs.wordWrap}>
        <div>{lines.slice(0, max).map((line, index) => {
          if (line.kind !== "meta") return row(line, index);
          if (!line.gap) return <div key={index} className="rv-gap">{line.text}</div>;
          const { start, count } = line.gap;
          const shown = Math.min(count, expanded[start] ?? 0);
          const from = index === 0 ? start + count - shown : start;
          return <React.Fragment key={index}>
            <button type="button" className="rv-gap" onClick={() =>
              setExpanded(old => ({ ...old, [start]: shown === count ? 0 : Math.min(count, shown + 40) }))}>
              <ChevronsUpDown size={13} />
              {shown === count ? "收起 " + count + " 行" : (index === 0 ? "上方 " : "") + (count - shown) + " 行未改动"}
            </button>
            {Array.from({ length: shown }, (_, k) => row({ kind: "ctx", newLine: from + k, oldLine: null,
              text: contents[from + k - 1] ?? "" }, -(from + k)))}
          </React.Fragment>;
        })}</div>
        {lines.length > max && <button type="button" className="rv-gap" onClick={() => setVisible(max + 240)}>继续显示后续 {lines.length - max} 行</button>}
      </div>)}
  </article>;
}
