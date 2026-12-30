import React, { useEffect, useState } from "react";
import { Search } from "lucide-react";
import type { GitReviewTargets } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import { formatExactTime, formatRelativeTime } from "./git-collab-model";

export function RepoHistory({ cwd, updatedAt, active, expanded, expand, select }: {
  cwd: string; updatedAt: number; active: boolean; expanded: boolean;
  expand: () => void; select: (sha: string) => void;
}) {
  const [commits, setCommits] = useState<GitReviewTargets["commits"]>();
  const [failure, setFailure] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (!active || !cwd) return;
    let current = true;
    setFailure("");
    daemonRpc.request<GitReviewTargets>("git.reviewTargets", { cwd }).then(result => {
      if (current) setCommits(result.commits);
    }).catch(error => { if (current) setFailure(error instanceof Error ? error.message : String(error)); });
    return () => { current = false; };
  }, [cwd, updatedAt, active]);
  const q = query.trim().toLowerCase();
  const rows = expanded ? commits?.filter(item => (item.subject + " " + item.sha).toLowerCase().includes(q)) : commits?.slice(0, 3);
  return <section className="go-history">
    <header>
      <h3>{expanded ? "提交记录" : "最近提交"}</h3>
      {!expanded && (commits?.length ?? 0) > 3 && <button className="oc-button oc-button--compact" onClick={expand}>查看更多</button>}
    </header>
    {expanded && <label className="go-search"><Search size={15} />
      <input value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索最近 80 条提交的说明或编号" /></label>}
    {failure ? <p className="go-message" role="alert">{failure}</p> : !commits ? <p className="go-message">正在读取提交记录…</p> :
      !rows?.length ? <p className="go-message">{q ? "没有匹配的提交" : "暂时没有提交"}</p> :
      <ol>{rows.map(item => <li key={item.sha}>
        <button type="button" onClick={() => select(item.sha)} title={item.subject}>
          <span>{item.subject || "无提交说明"}</span>
          <code>{item.sha.slice(0, 7)}</code>
          <time title={formatExactTime(item.timestamp)}>{formatRelativeTime(item.timestamp)}</time>
        </button>
      </li>)}</ol>}
  </section>;
}
