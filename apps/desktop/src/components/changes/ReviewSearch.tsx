import React, { useEffect, useState } from "react";
import { ChevronDown, ChevronUp, Loader2, Search, X } from "lucide-react";
import type { RepoChangesController } from "../../lib/useRepoChanges";
import { findMatches, reviewLines, type Match } from "./review-lines";

export function ReviewSearch({ c, query, update, ignoreWhitespace, focus, close }: {
  c: RepoChangesController; query: string; update: (next: string) => void; ignoreWhitespace: boolean;
  focus: (value?: Match) => void; close: () => void;
}) {
  const [matches, setMatches] = useState<Match[]>([]);
  const [index, setIndex] = useState(0);
  const [pending, setPending] = useState(false);
  const [partial, setPartial] = useState(false);
  useEffect(() => {
    let stop = false;
    setIndex(0);
    setMatches([]);
    setPartial(false);
    focus();
    setPending(!!query && c.active);
    if (!query || !c.active) return;
    const timer = window.setTimeout(async () => {
      const hits: Match[] = [];
      let skipped = false;
      for (const file of c.changes?.files ?? []) {
        if (stop) return;
        if (file.binary || file.truncated) { skipped = true; continue; }
        try {
          const data = await c.readFile(file.path);
          if (stop) return;
          hits.push(...findMatches(file.path, reviewLines(data, ignoreWhitespace), query, 1000 - hits.length));
          if (hits.length >= 1000) { skipped = true; break; }
        } catch { skipped = true; }
      }
      if (stop) return;
      setPartial(skipped);
      setMatches(hits);
      setPending(false);
      focus(hits[0]);
    }, 240);
    return () => { stop = true; window.clearTimeout(timer); };
  }, [c.readFile, c.changes, c.active, query, ignoreWhitespace, focus]);

  const step = (by: number) => {
    if (!matches.length) return;
    const next = (index + by + matches.length) % matches.length;
    setIndex(next);
    focus(matches[next]);
  };
  return <div className="rv-search" role="search">
    <label className="rv-input"><Search size={15} />
      <input autoFocus placeholder="在差异中搜索" value={query} onChange={e => update(e.target.value)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") { e.stopPropagation(); close(); }
          if (e.key === "Enter") step(e.shiftKey ? -1 : 1);
        }} /></label>
    {pending ? <Loader2 size={15} className="animate-spin" /> :
      <span aria-live="polite" title={partial ? "最多显示 1000 处匹配，跳过二进制和无法显示的文件" : undefined}>
        {matches.length ? index + 1 : 0} / {matches.length}{partial ? " *" : ""}
      </span>}
    <button className="rv-icon" title="上一个匹配" disabled={!matches.length} onClick={() => step(-1)}><ChevronUp size={15} /></button>
    <button className="rv-icon" title="下一个匹配" disabled={!matches.length} onClick={() => step(1)}><ChevronDown size={15} /></button>
    <button className="rv-icon" title="关闭搜索" onClick={close}><X size={15} /></button>
  </div>;
}
