import React, { useLayoutEffect, useRef, useState } from "react";
import { Activity, ListTree, Search } from "lucide-react";
import { StatusLabel } from "./WorkflowParts";
import type { LogEntry } from "./workflow-log";

const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const shortClock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

export function WorkflowOperations({ entries, live, drawer, compact, searching, onInspect, onSelect }: {
  entries: LogEntry[]; live: boolean; drawer?: boolean; compact?: boolean; searching?: boolean; onInspect?: () => void;
  onSelect: (nodeId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [onlyErrors, setOnlyErrors] = useState(false);
  const concise = drawer && compact;
  const showSearch = drawer && (!compact || searching);
  const history = useRef<HTMLOListElement>(null);
  const following = useRef(true);
  const needle = query.trim().toLowerCase();
  const filtered = !drawer ? entries.slice(-3) : entries.filter(row => {
    if (!showSearch) return !row.redundant;
    if (onlyErrors && row.state !== "failed") return false;
    return [row.label, row.who, row.verb].join(" ").toLowerCase().includes(needle);
  });
  useLayoutEffect(() => {
    const list = history.current;
    if (!list || !concise) return;
    if (showSearch) {
      list.scrollTop = 0;
      following.current = true;
    } else if (following.current) list.scrollTop = list.scrollHeight;
  }, [concise, showSearch, filtered.length]);
  return <section className="oc-flow-operations" data-drawer={Boolean(drawer)} data-concise={concise} aria-label="执行记录">
    {showSearch && <div className="oc-flow-log-search">
      <label className="oc-field"><Search size={15} />
        <input className="oc-field-inner" autoFocus={concise} placeholder="搜索操作或 Agent" aria-label="搜索执行记录" value={query}
          onChange={event => setQuery(event.target.value)} />
      </label>
      <button type="button" className="oc-flow-btn" aria-pressed={onlyErrors} onClick={() => setOnlyErrors(!onlyErrors)}>仅异常</button>
    </div>}
    {!drawer && <div className="oc-flow-log-head">
      <Activity size={17} /><strong>{compact ? "最近记录" : "执行记录"}</strong>
      {live && !compact && <span>实时</span>}
      {onInspect && <button type="button" onClick={onInspect}><ListTree size={15} />全部记录</button>}
    </div>}
    {!filtered.length ? <p className="oc-flow-muted">{entries.length ? "没有匹配的记录" : live ? "正在等待第一条执行记录…" : "本轮暂无操作记录"}</p> :
      <ol ref={history} onScroll={event => {
        const list = event.currentTarget;
        if (!showSearch) following.current = list.scrollHeight - list.scrollTop - list.clientHeight < 8;
      }}>{filtered.map((row, i) => {
        const body = <>
          <time>{row.at && Number.isFinite(row.at) && row.at < 8.64e15 ? (concise ? shortClock : clock).format(row.at) : "—"}</time>
          <StatusLabel state={row.state} iconOnly caption={row.state === "pending" ? "操作记录" : undefined} />
          {!concise && <><span title={row.who}>{row.who}</span><span>{row.verb}</span></>}
          <span className="oc-flow-log-label" data-tone={row.state} title={concise ? row.who + " · " + row.label : row.label}>
            {concise && <><span className="sr-only">{row.who}</span>{row.verb !== "操作" && row.verb + " "}</>}{row.label}
          </span>
        </>;
        return <li key={i}>
          {row.nodeId ? <button type="button" className="oc-flow-log-row" onClick={() => onSelect(row.nodeId!)}>{body}</button>
            : <div className="oc-flow-log-row">{body}</div>}
        </li>;
      })}</ol>}
  </section>;
}
