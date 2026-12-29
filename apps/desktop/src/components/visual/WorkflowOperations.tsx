import React, { useState } from "react";
import { Activity, ListTree, Search } from "lucide-react";
import { StatusLabel } from "./WorkflowParts";
import type { LogEntry } from "./workflow-log";

const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

export function WorkflowOperations({ entries, live, drawer, compact, onInspect, onSelect }: {
  entries: LogEntry[]; live: boolean; drawer?: boolean; compact?: boolean; onInspect?: () => void;
  onSelect: (nodeId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [onlyErrors, setOnlyErrors] = useState(false);
  const filtered = drawer ? entries.filter(row => (!onlyErrors || row.state === "failed") &&
    [row.label, row.who, row.verb].join(" ").toLowerCase().includes(query.trim().toLowerCase())) : entries.slice(-3);
  return <section className="oc-flow-operations" data-drawer={Boolean(drawer)} aria-label="执行记录">
    {drawer ? <div className="oc-flow-log-search">
      <label className="oc-field"><Search size={15} />
        <input className="oc-field-inner" placeholder="搜索操作或 Agent" aria-label="搜索执行记录" value={query}
          onChange={event => setQuery(event.target.value)} />
      </label>
      <button type="button" className="oc-flow-btn" aria-pressed={onlyErrors} onClick={() => setOnlyErrors(!onlyErrors)}>仅异常</button>
    </div> : <div className="oc-flow-log-head">
      <Activity size={17} /><strong>{compact ? "最近记录" : "执行记录"}</strong>
      {live && !compact && <span>实时</span>}
      {onInspect && <button type="button" onClick={onInspect}><ListTree size={15} />全部记录</button>}
    </div>}
    {!filtered.length ? <p className="oc-flow-muted">{entries.length ? "没有匹配的记录" : live ? "正在等待第一条执行记录…" : "本轮暂无操作记录"}</p> :
      <ol>{filtered.map((row, i) => {
        const body = <>
          <time>{row.at && Number.isFinite(row.at) && row.at < 8.64e15 ? clock.format(row.at) : "—"}</time>
          <StatusLabel state={row.state} iconOnly caption={row.state === "pending" ? "操作记录" : undefined} />
          <span title={row.who}>{row.who}</span><span>{row.verb}</span>
          <span className="oc-flow-log-label" data-tone={row.state} title={row.label}>{row.label}</span>
        </>;
        return <li key={i}>
          {row.nodeId ? <button type="button" className="oc-flow-log-row" onClick={() => onSelect(row.nodeId!)}>{body}</button>
            : <div className="oc-flow-log-row">{body}</div>}
        </li>;
      })}</ol>}
  </section>;
}
