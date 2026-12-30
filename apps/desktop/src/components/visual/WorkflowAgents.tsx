import React from "react";
import { ChevronRight } from "lucide-react";
import type { VisualNodeItem, VisualOverview } from "./agent-visual-model";
import { ordinal, primaryStep, stepSummary, type WorkflowView } from "./workflow-view";
import { StepState } from "./WorkflowParts";
import { ExecutionAvatar } from "./ExecutionAvatar";

/** A planned role and an ephemeral worker claim have different owners. Keep
 * the real claim tree separate, and group the plan by executor in this round. */
export function WorkflowAgents({ items, view, overview, onSelect }: {
  items: VisualNodeItem[]; view: WorkflowView; overview: VisualOverview; onSelect: (id: string) => void;
}) {
  const groups = new Map<string, VisualNodeItem[]>();
  for (const item of items) {
    const tasks = groups.get(item.expertId) ?? [];
    tasks.push(item);
    groups.set(item.expertId, tasks);
  }
  return <section className="oc-flow-agents" aria-label="按执行者查看步骤">
    <h3>{groups.size} 个 Agent <span>共分配 {items.length} 个步骤</span></h3>
    {groups.size > 0 ? <div className="oc-flow-agent-table">
      <div className="oc-flow-agent-header"><span>执行者</span><span>分配的步骤</span><span>当前状态</span><span>最新进展</span></div>
      {[...groups].map(([id, steps]) => {
        const active = primaryStep(steps)!;
        return <div className="oc-flow-agent-row" key={id}>
          <div><ExecutionAvatar id={id} size={26} /><strong title={active.agentName}>{active.agentName}</strong></div>
          <div>{steps.map(step => <button type="button" key={step.nodeId} onClick={() => onSelect(step.nodeId)}>
            <StepState item={step} view={view} iconOnly />
            <span>{ordinal(view.positions.get(step.nodeId)!)}　{step.title}</span>
          </button>)}</div>
          <StepState item={active} view={view} />
          <button type="button" onClick={() => onSelect(active.nodeId)}>
            <span>{stepSummary(active, overview.nodeMap)}</span><ChevronRight size={17} />
          </button>
        </div>;
      })}
    </div> : <p className="oc-flow-muted">没有匹配的步骤</p>}
  </section>;
}
