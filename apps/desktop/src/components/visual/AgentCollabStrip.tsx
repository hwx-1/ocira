import React, { useMemo } from "react";
import {
  CheckCircle2,
  ChevronRight,
  Circle,
  CircleX,
  Loader2,
  Network,
  ShieldAlert
} from "lucide-react";
import type { ExpertConfig } from "@myagent/protocol-sdk";
import type { NodeState } from "../../lib/workspace-types";
import { estimateNodeProgress, getAgentAccent } from "./agent-visual-model";

interface AgentCollabStripProps {
  workNodes: NodeState[];
  experts: ExpertConfig[];
  onOpenVisual: (nodeId?: string) => void;
}

/**
 * 对话流内嵌的多 Agent 实时协作概览条：
 * 直接展示每个 Agent 认领了什么任务及当前进度，点击任意任务可一键跳到编程视图查看完整详情。
 */
export function AgentCollabStrip({ workNodes, experts, onOpenVisual }: AgentCollabStripProps) {
  const expertMap = useMemo(() => new Map(experts.map((e) => [e.id, e])), [experts]);

  const summary = useMemo(() => {
    const agentIds = new Set<string>();
    let completed = 0;
    let running = 0;
    let waiting = 0;
    let pctSum = 0;
    for (const node of workNodes) {
      agentIds.add(node.expertId || "default-agent");
      if (node.status === "completed") completed += 1;
      if (node.status === "running") running += 1;
      if (node.status === "waiting_approval") waiting += 1;
      pctSum += estimateNodeProgress(node);
    }
    const overallPct = workNodes.length > 0 ? Math.round(pctSum / workNodes.length) : 0;
    return { agentCount: agentIds.size, completed, running, waiting, overallPct };
  }, [workNodes]);

  if (workNodes.length === 0) return null;

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      {/* 顶栏 */}
      <div className="flex items-center gap-2 border-b border-line/80 bg-subtle/50 px-3 py-2">
        <Network size={13} className="shrink-0 text-fg-muted" />
        <span className="text-[12px] font-semibold text-fg">
          Agent 协作分工
        </span>
        <span className="rounded-full bg-active px-1.5 py-0.5 text-[10.5px] tabular-nums text-fg-muted">
          {summary.agentCount} 个 Agent · {summary.completed}/{workNodes.length}
        </span>
        {summary.running > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full bg-blue/10 px-1.5 py-0.5 text-[10.5px] text-blue">
            <Loader2 size={10} className="animate-spin" />
            <span>{summary.running} 进行中</span>
          </span>
        )}
        {summary.waiting > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-bg px-1.5 py-0.5 text-[10.5px] text-amber">
            <ShieldAlert size={10} />
            <span>{summary.waiting} 待审批</span>
          </span>
        )}
        <div className="flex-1" />
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-0.5 text-[11px] font-medium text-fg hover:bg-hover"
          onClick={() => onOpenVisual()}
        >
          <span>编程视图</span>
          <ChevronRight size={11} />
        </button>
      </div>

      {/* 认领任务卡片网格 */}
      <div className="grid grid-cols-1 gap-2 p-2.5 sm:grid-cols-2">
        {workNodes.map((node) => {
          const exp = expertMap.get(node.expertId);
          const agentName = exp?.name ?? (node.expertId || "主控 Agent");
          const accent = getAgentAccent(node.expertId || "default-agent");
          const pct = estimateNodeProgress(node);
          const latestPhase = node.phases[node.phases.length - 1] ?? "";
          const isRunning = node.status === "running";

          return (
            <button
              key={node.nodeId}
              type="button"
              onClick={() => onOpenVisual(node.nodeId)}
              className="group flex flex-col gap-1.5 rounded-lg border border-line bg-subtle/40 px-2.5 py-2 text-left transition-colors hover:border-line-strong hover:bg-hover/60"
            >
              <div className="flex items-center gap-1.5">
                <span className={`inline-flex max-w-[65%] items-center gap-1 truncate rounded-full px-1.5 py-0.5 text-[10px] font-medium ${accent.badgeClass}`}>
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${accent.dotClass} ${isRunning ? "animate-pulse" : ""}`} />
                  <span className="truncate">{agentName}</span>
                </span>
                <span className="ml-auto shrink-0">
                  {isRunning ? (
                    <Loader2 size={12} className="animate-spin text-blue" />
                  ) : node.status === "completed" ? (
                    <CheckCircle2 size={12} className="text-green" />
                  ) : node.status === "failed" ? (
                    <CircleX size={12} className="text-red" />
                  ) : node.status === "waiting_approval" ? (
                    <ShieldAlert size={12} className="text-amber" />
                  ) : (
                    <Circle size={12} className="text-fg-faint" />
                  )}
                </span>
              </div>

              <div className="truncate text-[12px] font-medium text-fg" title={node.title}>
                {node.title}
              </div>

              <div className="flex items-center gap-2">
                <div className="h-1 flex-1 overflow-hidden rounded-full bg-active">
                  <div
                    className={`h-full rounded-full transition-[width] duration-300 ${
                      node.status === "failed"
                        ? "bg-red"
                        : node.status === "completed"
                          ? "bg-green"
                          : node.status === "waiting_approval"
                            ? "bg-amber"
                            : "bg-blue"
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <span className="max-w-[55%] truncate text-[10.5px] text-fg-faint">
                  {latestPhase || `${pct}%`}
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
