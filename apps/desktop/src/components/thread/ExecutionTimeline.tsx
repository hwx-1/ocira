import React, { useEffect, useState } from "react";
import { CheckCircle2, Circle, CircleX, Network } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import type { NodeState } from "../../lib/workspace-types";
import { formatDuration } from "./activity-model";

type TimedNode = Pick<NodeState, "startedAt" | "completedAt" | "updatedAt" | "status" | "nodeId">;

/** Display only measured intervals. Pending steps belong in the plan, not the timeline. */
export function executionIntervals<T extends TimedNode>(nodes: T[], now: number, live: boolean) {
  const rows = nodes.flatMap(node => {
    const start = node.startedAt;
    const running = live && (node.status === "running" || node.status === "waiting_approval");
    const end = node.completedAt ?? (running ? now : node.updatedAt);
    return start != null && end != null && end > start ? [{ node, start, end }] : [];
  }).sort((a, b) => a.start - b.start);
  if (rows.length < 2) return null;
  const origin = rows[0].start;
  let last = origin;
  let parallel = false;
  for (const row of rows) {
    if (row.start < last) parallel = true;
    last = Math.max(last, row.end);
  }
  return { parallel, rows: rows.map(({ node, start, end }) => ({
    node, duration: end - start, offset: (start - origin) / (last - origin), width: (end - start) / (last - origin)
  })) };
}

export function ExecutionTimeline({ nodes, live, expertName, inspect }: {
  nodes: NodeState[]; live: boolean; expertName: (id: string) => string; inspect: (id?: string) => void;
}) {
  const en = useI18n().lang === "en";
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  const timeline = executionIntervals(nodes, now, live);
  if (!timeline) return null;
  return <section className="oc-execution">
    <header>
      <strong>{timeline.parallel ? (en ? "Parallel tasks" : "并行任务") : (en ? "Execution timeline" : "执行时间线")}</strong>
      <button type="button" className="oc-button oc-button--compact text-fg-muted" onClick={() => inspect()}>
        <Network size={14} />{en ? "Details" : "查看详情"}
      </button>
    </header>
    <div>
      {timeline.rows.map(({ node, offset, width, duration }) => (
        <button className="oc-interval" key={node.nodeId} type="button" onClick={() => inspect(node.nodeId)} title={node.title}>
          <span className="min-w-0">
            <span className="block truncate font-medium">{expertName(node.expertId)}</span>
            <span className="mt-1 block truncate text-xs text-fg-muted">{node.title}</span>
          </span>
          <span className="oc-track" aria-hidden><i style={{ marginLeft: offset * 100 + "%", width: width * 100 + "%" }} /></span>
          <span className="flex items-center justify-end gap-2 text-xs tabular-nums text-fg-muted">
            {formatDuration(duration)}
            {node.status === "completed" ? <CheckCircle2 size={14} className="text-green" /> :
              node.status === "failed" ? <CircleX size={14} className="text-red" /> : <Circle size={14} />}
          </span>
        </button>
      ))}
    </div>
  </section>;
}
