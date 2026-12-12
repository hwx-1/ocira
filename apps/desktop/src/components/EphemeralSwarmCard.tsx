import React, { useState } from "react";
import { Bot, CheckCircle2, ChevronDown, ChevronRight, Loader2, Network, Trash2, XCircle } from "lucide-react";
import type { EphemeralSwarmView } from "../lib/workspace-types";

/** 临时多 Agent 协同面板：实时展示一主多子 / 多主多子创建、任务认领、阶段性汇报及任务结束后的自动销毁状态 */
export function EphemeralSwarmCard({ swarm }: { swarm: EphemeralSwarmView }) {
  const [open, setOpen] = useState(!swarm.destroyed);
  const isMultiLead = swarm.agents.some((a) => a.role === "lead" || a.depth >= 2);
  const runningTasks = swarm.tasks.filter((t) => t.status === "running" || t.status === "claimed").length;
  const completedTasks = swarm.tasks.filter((t) => t.status === "completed").length;

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-subtle/50">
      <button
        type="button"
        className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-xs hover:bg-hover/60"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <Network size={14} className="shrink-0 text-amber" />
        <span className="font-semibold text-fg">
          多 Agent 并发协同（{isMultiLead ? "多主多子" : "一主多子"}）
        </span>
        <span className="rounded-full bg-active px-2 py-0.5 text-[11px] text-fg-muted">
          {swarm.agents.length} 个临时 Agent · {completedTasks}/{swarm.tasks.length} 任务完成
        </span>
        {!swarm.destroyed && runningTasks > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full bg-green-bg px-2 py-0.5 text-[11px] text-green">
            <Loader2 size={10} className="animate-spin" />
            并发执行中
          </span>
        )}
        {swarm.destroyed && (
          <span
            className="inline-flex items-center gap-1 rounded-full bg-active px-2 py-0.5 text-[11px] text-fg-faint"
            title={swarm.destroyReason}
          >
            <Trash2 size={10} />
            已自动销毁 {swarm.destroyedCount} 个临时 Agent
          </span>
        )}
        <span className="ml-auto text-fg-faint">
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
      </button>

      {open && (
        <div className="space-y-3 border-t border-line px-3.5 py-3">
          {swarm.agents.length > 0 && (
            <div>
              <div className="mb-1.5 text-[11px] font-medium text-fg-faint">临时 Agent 拓扑</div>
              <div className="flex flex-wrap gap-1.5">
                {swarm.agents.map((agent) => (
                  <span
                    key={agent.id}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] ${
                      agent.status === "busy"
                        ? "border-amber-border bg-amber-bg text-amber"
                        : agent.status === "destroyed"
                          ? "border-line bg-surface/60 text-fg-faint line-through"
                          : "border-line bg-surface text-fg-muted"
                    }`}
                    style={{ marginLeft: agent.depth > 1 ? 8 : 0 }}
                  >
                    <Bot size={12} className="shrink-0" />
                    <span className="font-medium">{agent.name}</span>
                    <span className="rounded bg-black/5 px-1 text-[10px]">
                      {agent.role === "lead" ? "子主控" : "执行者"}
                    </span>
                    <span className="text-[10px] opacity-80">
                      {agent.status === "busy" ? "执行中" : agent.status === "destroyed" ? "已销毁" : "空闲"}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          )}

          {swarm.tasks.length > 0 && (
            <div>
              <div className="mb-1.5 text-[11px] font-medium text-fg-faint">任务板与阶段性汇报</div>
              <div className="space-y-2">
                {swarm.tasks.map((task) => {
                  const latest = task.progress.at(-1);
                  return (
                    <div key={task.id} className="rounded-lg border border-line bg-surface px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        {task.status === "completed" ? (
                          <CheckCircle2 size={13} className="shrink-0 text-green" />
                        ) : task.status === "failed" || task.status === "cancelled" ? (
                          <XCircle size={13} className="shrink-0 text-red" />
                        ) : (
                          <Loader2 size={13} className={`shrink-0 text-amber ${task.status === "open" ? "" : "animate-spin"}`} />
                        )}
                        <span className="font-medium text-fg">{task.title}</span>
                        {task.claimedByName && (
                          <span className="rounded-full bg-subtle px-2 py-0.5 text-[10.5px] text-fg-muted">
                            认领者：{task.claimedByName}
                          </span>
                        )}
                        {latest?.percent !== undefined && (
                          <span className="ml-auto font-code text-[11px] text-fg-faint">{latest.percent}%</span>
                        )}
                      </div>
                      {task.progress.length > 0 && (
                        <ul className="mt-1.5 space-y-1 border-l-2 border-line pl-2.5 text-[11.5px] text-fg-muted">
                          {task.progress.map((item, idx) => (
                            <li key={idx} className="leading-[1.5]">
                              <span className="font-medium text-fg">[{item.phase}]</span> {item.summary}
                              {item.percent !== undefined ? ` (${item.percent}%)` : ""}
                            </li>
                          ))}
                        </ul>
                      )}
                      {task.error && (
                        <div className="mt-1.5 text-[11.5px] text-red">{task.error}</div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
