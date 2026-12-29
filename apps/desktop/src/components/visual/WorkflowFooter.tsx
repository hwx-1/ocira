import React from "react";
import { ArrowUpRight, MonitorCheck, PencilLine, Play } from "lucide-react";
import type { VisualOverview } from "./agent-visual-model";
import { ordinal, stepSummary, type WorkflowView } from "./workflow-view";
import type { WorkflowCommands } from "./workflow-commands";
import type { Pane } from "./WorkflowDrawer";
import { StatusLabel } from "./WorkflowParts";
import type { LogEntry } from "./workflow-log";
import { WorkflowOperations } from "./WorkflowOperations";

export function WorkflowFooter({ overview, view, commands, entries, onPane, pane }: {
  overview: VisualOverview; view: WorkflowView; commands: WorkflowCommands; entries: LogEntry[];
  pane?: Pane; onPane: (next: Pane) => void;
}) {
  const { focus, status, nodes, completed } = view;
  if (!focus) return null;
  const action = view.actionFor(focus);
  const result = status === "completed";
  const paused = Boolean(view.control?.paused);
  const retry = action === "retry";
  const id = focus.nodeId;
  const number = ordinal(view.positions.get(id)!);
  const info = stepSummary(focus, overview.nodeMap);
  const title = result ? "工作流已完成" : paused ? "执行已暂停" : focus.title;
  const label = result ? "交付结果" : paused ? "暂停位置" : retry ? "异常步骤" :
    view.historical ? "历史步骤" : focus.status === "pending" ? "待执行步骤" : focus.status === "completed" ? "已完成步骤" : "当前步骤";
  const summary = result ? completed + " 个步骤完成，可查看交付内容和执行记录。" :
    paused ? "暂停派发新操作，已发出的请求会继续返回结果。" :
    retry ? info : focus.agentName + " · " + info;
  return <div className="oc-flow-footer" data-compact={Boolean(pane)}>
    <WorkflowOperations entries={entries} live={view.live && !paused} compact={Boolean(pane)}
      onInspect={pane?.kind === "log" ? undefined : () => onPane({ kind: "log" })}
      onSelect={id => onPane({ kind: "step", id })} />
    {!pane && <section className="oc-flow-focus" aria-label="执行概览与下一步">
      <span className="sr-only">{completed}/{nodes.length} 个节点已完成</span>
      <div>
        <StatusLabel state={paused ? "paused" : result ? "completed" : focus.status} caption={label + "　" + number} />
        <strong title={title}>{title}</strong>
        <p title={summary}>{summary}</p>
        <button type="button" className="oc-flow-link" onClick={() => onPane({ kind: "step", id })}>
          <ArrowUpRight size={14} />{retry ? "查看原因" : "查看详情"}
        </button>
      </div>
      {paused ? <button type="button" className="oc-flow-btn is-primary" disabled={commands.busy} onClick={() => void commands.send("resume")}>
        <Play size={16} />继续执行
      </button> : result ? <button type="button" className="oc-flow-btn is-primary" onClick={() => onPane({ kind: "result" })}>
        <MonitorCheck size={16} />查看预览
      </button> : action && <button type="button" className="oc-flow-btn is-primary" disabled={commands.busy}
        onClick={() => onPane({ kind: "edit", id })}><PencilLine size={15} />{retry ? "修改并重试" : "修改步骤"}</button>}
    </section>}
  </div>;
}
