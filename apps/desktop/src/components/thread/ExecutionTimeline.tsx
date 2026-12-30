import React from "react";
import { CheckCircle2, ChevronDown, ChevronRight, Circle, CircleX, GitFork, LoaderCircle, ShieldAlert, SkipForward, Square } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import type { NodeState } from "../../lib/workspace-types";
import { classifyToolLabel, formatDuration, shortenTarget, type ToolStep } from "./activity-model";
import { useNow } from "./ThreadPrimitives";
import { ExecutionAvatar } from "../visual/ExecutionAvatar";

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
  // A step overlaps either an earlier interval or its next neighbour. Serial
  // setup and verification stay in the plan, outside the parallel time scale.
  let previousEnd = -Infinity;
  const overlaps = rows.filter(({ start, end }, index) => {
    const concurrent = start < previousEnd || (rows[index + 1]?.start ?? Infinity) < end;
    previousEnd = Math.max(previousEnd, end);
    return concurrent;
  });
  const parallel = overlaps.length > 0;
  const visible = parallel ? overlaps : rows;
  const origin = visible[0].start;
  const last = visible.reduce((max, row) => Math.max(max, row.end), origin);
  return { parallel, rows: visible.map(({ node, start, end }) => ({
    node, duration: end - start, offset: (start - origin) / (last - origin), width: (end - start) / (last - origin)
  })) };
}

function IntervalStatus({ node, live, en, recovered }: { node: NodeState; live: boolean; en: boolean; recovered: boolean }) {
  if (recovered) return <CheckCircle2 size={16} className="text-green" aria-label={en ? "Recovered" : "已修复"} />;
  if (node.skipped || node.skippedByUser) return <SkipForward size={16} aria-label={en ? "Skipped" : "已跳过"} />;
  if (node.status === "completed") return <CheckCircle2 size={16} className="text-green" aria-label={en ? "Completed" : "已完成"} />;
  if (node.status === "failed") return <CircleX size={16} className="text-red" aria-label={en ? "Failed" : "失败"} />;
  if (live && node.status === "waiting_approval") return <ShieldAlert size={16} className="text-amber" aria-label={en ? "Pending approval" : "待审批"} />;
  if (live && node.status === "running") return <LoaderCircle size={16} className="motion-safe:animate-spin" aria-label={en ? "Running" : "执行中"} />;
  return <Circle size={16} aria-label={en ? "Unconfirmed" : "未确认"} />;
}

export function ExecutionTimeline({ nodes, live, expertName, inspect, steps }: {
  nodes: NodeState[]; live: boolean; expertName: (id: string) => string; inspect: (id?: string) => void;
  steps?: { open: boolean; toggle: () => void };
}) {
  const en = useI18n().lang === "en";
  const now = useNow(live && nodes.some(n => n.status === "running" || n.status === "waiting_approval"));
  const timeline = executionIntervals(nodes, now, live);
  if (!timeline && !steps) return null;
  const title = timeline?.parallel ? (en ? "Parallel tasks" : "并行任务") : (en ? "Execution timeline" : "执行时间线");
  const toggleLabel = steps?.open ? (en ? "Hide steps" : "收起步骤") : (en ? "Show steps" : "查看步骤");
  const completed = new Set(nodes.filter(n => n.status === "completed").map(n => n.nodeId));
  // Only attribute a handoff when every displayed branch has the same completed predecessor.
  const handoff = timeline?.parallel && live && nodes.find(candidate =>
    candidate.status === "completed" && !candidate.skipped &&
    timeline.rows.every(({ node }) => node.dependsOn?.includes(candidate.nodeId)));
  return <>
    {handoff && <button type="button" className="oc-handoff" onClick={() => inspect(handoff.nodeId)}>
      <ExecutionAvatar id={handoff.expertId} size={36} />
      <strong className="truncate">{expertName(handoff.expertId)}</strong>
      <span className="truncate">{handoff.title}</span>
      {handoff.completedAt != null && <time>{new Date(handoff.completedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>}
      <span className="line-clamp-2">{handoff.phases.at(-1) ||
        (en ? "Completed" : "已完成")}</span>
    </button>}
    <section className="oc-execution">
      <header>
        {steps ? <button type="button" className="inline-flex min-w-0 items-center" onClick={steps.toggle}
          aria-expanded={steps.open} aria-label={timeline ? title + " · " + toggleLabel : toggleLabel} title={toggleLabel}>
          <strong className="truncate text-sm">{timeline ? title : toggleLabel}</strong>
          {steps.open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button> : <strong>{title}</strong>}
        <button type="button" className="oc-button oc-button--compact text-fg-muted" onClick={() => inspect()}>
          <GitFork size={15} />{en ? "Details" : "查看详情"}
        </button>
      </header>
      <div>
        {timeline?.rows.map(({ node, offset, width, duration }) => (
          <button className="oc-interval" key={node.nodeId} type="button" onClick={() => inspect(node.nodeId)}
            title={[expertName(node.expertId), node.title, node.failureSummary || node.phases.at(-1)].filter(Boolean).join("\n")}>
            <span className="flex min-w-0 items-center gap-4">
              <ExecutionAvatar id={node.expertId} size={32} />
              <span className="min-w-0">
                <strong className="block truncate text-sm font-semibold">{expertName(node.expertId)}</strong>
                <span className="mt-0.5 block truncate text-[13px] text-fg-muted">{node.title}</span>
              </span>
            </span>
            <span className="oc-track" aria-hidden><i style={{ marginLeft: offset * 100 + "%", width: width * 100 + "%" }} /></span>
            <span className="flex items-center justify-end gap-2 text-xs tabular-nums text-fg-muted">
              {en ? formatDuration(duration) : formatDuration(duration).replace("h", " 小时").replace("m", " 分").replace("s", " 秒")}
              <IntervalStatus node={node} live={live} en={en} recovered={!!node.recoveredBy && completed.has(node.recoveredBy)} />
            </span>
          </button>
        ))}
      </div>
    </section>
  </>;
}

export function RunningOperation({ node, tool, workspace, inspect, stop }: {
  node: NodeState; tool: ToolStep; workspace: string; inspect: (id: string) => void; stop?: () => void;
}) {
  const en = useI18n().lang === "en";
  const info = classifyToolLabel(tool.label);
  return <div className="oc-running-operation">
    <LoaderCircle size={18} className="motion-safe:animate-spin" aria-hidden />
    <div className="min-w-0 flex-1">
      <button type="button" className="max-w-full truncate font-semibold hover:underline" onClick={() => inspect(node.nodeId)}>
        {en ? "Running · " : "正在"}{node.title}
      </button>
      <code>{info.category === "command" && info.target ? info.target : tool.label}</code>
      {workspace && info.category === "command" && <span className="block truncate text-xs text-fg-muted" title={workspace}>
        {en ? "Working directory" : "工作目录"} · {shortenTarget(workspace)}
      </span>}
    </div>
    {stop && <button type="button" className="oc-button shrink-0 bg-subtle" onClick={stop}>
      <Square size={14} />{en ? "Stop" : "停止"}
    </button>}
  </div>;
}
