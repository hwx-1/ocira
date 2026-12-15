import { ArrowRight, Bot, Clock3, Send } from "lucide-react";
import type { EphemeralSwarmView, TaskDetail } from "../../lib/workspace-types";
import { dependencyState } from "./execution-attention";
import { EphemeralSwarmCard } from "../EphemeralSwarmCard";

const STATUS = {
  open: ["待认领", "text-fg-muted"],
  claimed: ["已认领 · 等待执行", "text-blue"],
  running: ["执行中", "text-blue"],
  completed: ["已完成", "text-green"],
  failed: ["失败", "text-red"],
  cancelled: ["已取消", "text-fg-muted"]
} as const;

export function AgentClaimMap({ swarm, detail }: { swarm: EphemeralSwarmView; detail?: TaskDetail }) {
  const agentNames = new Map(swarm.agents.map((agent) => [agent.id, agent.name]));
  const board = new Map(swarm.tasks.map(task => [task.id, task]));
  const actor = (id: string) => agentNames.get(id) ?? detail?.nodes[id]?.title ?? id;
  return (
    <section aria-label="任务派发与认领关系" className="flex flex-col gap-3 px-3 pt-3">
      <ol className="m-0 grid list-none gap-2 p-0">
        {swarm.tasks.map((task) => {
          const claimant = task.claimedByName || (task.claimedByAgentId ? actor(task.claimedByAgentId) : "");
          const latest = task.progress.at(-1);
          const dependency = dependencyState(task.dependsOn, id => board.get(id));
          const [status, color] = STATUS[task.status];
          const dependencyText = dependency.kind === "blocked" ? `前置未交付：${dependency.title}`
            : dependency.kind === "waiting" ? `等待前置：${dependency.title}` : "";
          return (
            <li key={task.id} data-claim-state={task.status} className="rounded-xl bg-surface px-3 py-2.5">
              <div className="flex flex-wrap items-baseline justify-between gap-1.5">
                <strong className="min-w-0 break-words text-xs font-semibold text-fg">{task.title}</strong>
                <span className={`shrink-0 text-[11px] font-medium ${color}`}>{status}</span>
              </div>
              <div className="mt-2 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 text-[11px]">
                <div className="min-w-0 py-1">
                  <span className="flex items-center gap-1 text-fg-muted"><Send size={11} aria-hidden /> 派发方</span>
                  <span className="block break-words font-medium text-fg">{actor(task.publisherAgentId)}</span>
                </div>
                <ArrowRight size={14} aria-hidden className={claimant ? "text-blue" : "text-fg-faint"} />
                <div className="min-w-0 py-1">
                  <span className="flex items-center gap-1 text-fg-muted">
                    {claimant ? <Bot size={11} aria-hidden /> : <Clock3 size={11} aria-hidden />} 认领方
                  </span>
                  <span className={`block break-words font-medium ${claimant ? "text-blue" : "text-fg"}`}>
                    {claimant || (task.status === "open" && task.assigneeAgentId ? `待 ${actor(task.assigneeAgentId)} 认领` : task.status === "open" ? "尚未认领" : "无认领记录")}
                  </span>
                </div>
              </div>
              {dependencyText && (task.status === "open" || task.status === "claimed" || task.status === "failed" || task.status === "cancelled") &&
                <div className="mt-1 text-[11px] text-fg-muted">{dependencyText}</div>}
              {task.error && (task.status === "failed" || task.status === "cancelled") &&
                <div className="mt-1 break-words text-[11px] text-red">{task.error}</div>}
              {task.status === "completed" && task.outputSummary &&
                <div className="mt-1 break-words text-[11px] text-fg-muted">交付：{task.outputSummary}</div>}
              {latest && task.status === "running" && (
                <div className="mt-1.5 flex items-start justify-between gap-2 text-[11px] text-fg-muted">
                  <span className="min-w-0 break-words" title={latest.summary}>{latest.phase} · {latest.summary}</span>
                  {task.status === "running" && typeof latest.percent === "number" && Number.isFinite(latest.percent)
                    && latest.percent >= 0 && latest.percent <= 100 && <span className="shrink-0 tabular-nums">{latest.percent}%</span>}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      <EphemeralSwarmCard swarm={swarm} detail={detail} defaultOpen={false} />
    </section>
  );
}
