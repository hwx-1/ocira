import React, { useContext, useEffect, useState } from "react";
import { Bot, CheckCircle2, ChevronDown, ChevronRight, Hand, Loader2, Network, PanelRightOpen, Send, Trash2, XCircle } from "lucide-react";
import { DelegatedTaskDrawer } from "./DelegatedTaskDrawer";
import { TaskProgress } from "./Controls";
import { reportedPercent } from "../lib/group-work";
import { DelegatedOverlayAllowed } from "../lib/delegated-overlay";
import { useI18n } from "../lib/i18n";
import type { EphemeralSwarmView, TaskDetail } from "../lib/workspace-types";

/** 临时多 Agent 协同面板：实时展示一主多子 / 多主多子创建、任务认领、阶段性汇报及任务结束后的自动销毁状态 */
export function EphemeralSwarmCard({ swarm, detail, defaultOpen, taskId }: {
  swarm: EphemeralSwarmView; detail?: TaskDetail; defaultOpen?: boolean; taskId?: string;
}) {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const [selected, setSelected] = useState<string>();
  const overlayAllowed = useContext(DelegatedOverlayAllowed);
  useEffect(() => { if (!overlayAllowed) setSelected(undefined); }, [overlayAllowed]);
  const inspected = swarm.tasks.find(task => task.id === selected);
  const [open, setOpen] = useState(defaultOpen ?? !swarm.destroyed);
  const isMultiLead = swarm.agents.some((a) => a.role === "lead" || a.depth >= 2);
  const runningTasks = swarm.tasks.filter((t) => t.status === "running").length;
  const completedTasks = swarm.tasks.filter((t) => t.status === "completed").length;
  const sentCount = swarm.tasks.length;
  const claimedCount = swarm.tasks.filter((t) => t.claimedByAgentId || t.claimedByName).length;
  const taskTitle = new Map(swarm.tasks.map((task) => [task.id, task.title]));
  const phaseLabel = {
    open: "待认领", claimed: "已认领 · 排队中", running: "执行中",
    completed: "已完成", failed: "失败", cancelled: "已取消"
  } as const;
  const actions = (swarm.actions ?? []).filter(
    (action) => action.kind === "task_published" || action.kind === "task_claimed"
  );
  /** 发布者可能是临时 Agent，也可能是正在执行子任务的 DAG 节点，依次解析名称 */
  const actorName = (agentId?: string, fallback?: string) => {
    if (agentId) {
      const agent = swarm.agents.find((a) => a.id === agentId);
      if (agent) return agent.name;
      const node = detail?.nodes?.[agentId];
      if (node) return node.title;
    }
    return fallback || agentId || "主控";
  };

  return (
    <div className="overflow-hidden rounded-xl bg-subtle/60">
      <button
        type="button"
        className="flex w-full flex-wrap items-center gap-2 px-3.5 py-2.5 text-left text-xs hover:bg-hover/60"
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
        {(sentCount > 0 || claimedCount > 0) && (
          <span className="rounded-full bg-blue/10 px-2 py-0.5 text-[11px] text-blue">
            发送 {sentCount} · 认领 {claimedCount}
          </span>
        )}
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
        <div className="space-y-3 px-3.5 pt-1 pb-3">
          {swarm.agents.length > 0 && (
            <div>
              <div className="mb-1.5 text-[11px] font-medium text-fg-faint">临时 Agent 拓扑</div>
              <div className="flex flex-wrap gap-1.5">
                {swarm.agents.map((agent) => (
                  <span
                    key={agent.id}
                    className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] ${
                      agent.status === "busy"
                        ? "bg-amber-bg text-amber"
                        : agent.status === "destroyed"
                          ? "bg-surface/60 text-fg-faint line-through"
                          : "bg-surface text-fg-muted"
                    }`}
                    style={{ marginLeft: agent.depth > 1 ? 8 : 0 }}
                  >
                    <Bot size={12} className="shrink-0" />
                    <span className="text-fg-muted">{actorName(agent.parentAgentId)} →</span>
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

          {actions.length > 0 && (
            <div>
              <div className="mb-1.5 text-[11px] font-medium text-fg-faint">调度动作</div>
              <ol className="space-y-1">
                {actions.map((action) => (
                  <li key={action.id} className="flex items-start gap-2 text-[11.5px] text-fg-muted">
                    <span className="mt-0.5 shrink-0">
                      {action.kind === "task_published" ? (
                        <Send size={11} className="text-blue" />
                      ) : (
                        <Hand size={11} className="text-amber" />
                      )}
                    </span>
                    <span className="min-w-0 flex-1 break-words">
                      <span className="font-medium text-fg">{actorName(action.agentId, action.agentName)}</span>
                      <span className="mx-1 text-fg-faint">·</span>
                      <span>{action.kind === "task_published" ? "发送任务" : "认领任务"}</span>
                      {action.title && <span className="text-fg">「{action.title}」</span>}
                    </span>
                    {action.timestamp > 0 && (
                      <time className="shrink-0 text-[10px] tabular-nums text-fg-faint">
                        {new Date(action.timestamp).toLocaleTimeString("zh-CN", {
                          hour: "2-digit",
                          minute: "2-digit"
                        })}
                      </time>
                    )}
                  </li>
                ))}
              </ol>
            </div>
          )}

          {swarm.tasks.length > 0 && (
            <div>
              <div className="mb-1.5 text-[11px] font-medium text-fg-faint">任务板与阶段性汇报</div>
              <div className="space-y-2">
                {swarm.tasks.map((task) => {
                  const latest = task.progress.at(-1);
                  const phase = task.status === "running" || task.status === "completed" || task.status === "failed"
                    ? task.status : "idle";
                  const reported = reportedPercent(latest?.percent);
                  const percent = phase === "completed" ? 100 : phase === "idle" || (phase === "failed" && reported === 100)
                    ? undefined : reported;
                  return (
                    <div key={task.id} data-board-status={task.status} className="rounded-lg bg-surface/80 px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        {task.status === "completed" ? (
                          <CheckCircle2 size={13} className="shrink-0 text-green" />
                        ) : task.status === "failed" || task.status === "cancelled" ? (
                          <XCircle size={13} className="shrink-0 text-red" />
                        ) : (
                          <Loader2 size={13} className={`shrink-0 ${phase === "running" ? "text-[var(--oc-running)] motion-safe:animate-spin" : "text-fg-muted"}`} />
                        )}
                        <span className="font-medium text-fg">{task.title}</span>
                        <span className="rounded-full bg-subtle px-2 py-0.5 text-[10.5px] text-fg-muted">{phaseLabel[task.status]}</span>
                        {task.claimedByName && (
                          <span className="rounded-full bg-subtle px-2 py-0.5 text-[10.5px] text-fg-muted">
                            认领者：{task.claimedByName}
                          </span>
                        )}
                        <div className="ml-auto flex items-center gap-1.5">
                          {percent != null && <span className="font-code text-[11px] text-fg-muted">{percent}%</span>}
                          {taskId && overlayAllowed && <button type="button" className="oc-button oc-button--icon oc-button--compact"
                            aria-label={zh ? `打开子任务记录：${task.title}` : `Open delegated task: ${task.title}`}
                            title={zh ? "打开子任务记录" : "Open delegated task"}
                            onClick={() => setSelected(task.id)}>
                            <PanelRightOpen size={13} aria-hidden />
                          </button>}
                        </div>
                      </div>
                      <div className="mt-1.5 break-words text-[11px] text-fg-muted">
                        派发：{actorName(task.publisherAgentId)} → {task.claimedByName ?? (task.assigneeAgentId ? actorName(task.assigneeAgentId) : "空闲协作者自动认领")}
                      </div>
                      {task.dependsOn.length > 0 && (
                        <div className="mt-1 break-words text-[11px] text-fg-muted">
                          依赖：{task.dependsOn.map((id) => taskTitle.get(id) ?? id).join("、")}
                        </div>
                      )}
                      <TaskProgress label={zh ? `${task.title}的执行进度` : `Progress for ${task.title}`} state={phase} value={percent} />
                      {task.progress.length > 0 && (
                        <ul className="mt-2 space-y-1 text-[11.5px] text-fg-muted">
                          {task.progress.map((item, idx) => (
                            <li key={idx} className="leading-[1.5]">
                              <span className="font-medium text-fg">[{item.phase}]</span> {item.summary}
                              {item.percent !== undefined ? ` (${item.percent}%)` : ""}
                            </li>
                          ))}
                        </ul>
                      )}
                      {task.outputSummary && (
                        <div className="mt-2 whitespace-pre-wrap break-words rounded bg-subtle p-2 text-[11.5px] text-fg-muted">
                          <span className="font-semibold text-fg">交付结果：</span>{task.outputSummary}
                        </div>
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
      {open && overlayAllowed && taskId && inspected &&
        <DelegatedTaskDrawer key={taskId + ":" + inspected.id} taskId={taskId}
          boardTaskId={inspected.id} title={inspected.title} onClose={() => setSelected(undefined)} />}
    </div>
  );
}
