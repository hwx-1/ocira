import React, { useMemo } from "react";
import { CheckCircle2, ChevronUp, CircleAlert, GitFork, LoaderCircle, Maximize2, Monitor, Network, PencilLine, Sparkles } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { buildTaskVisualOverview, type VisualNodeItem } from "./agent-visual-model";
import type { AgentVisualBoardProps } from "./AgentVisualBoard";
import type { TaskSummary } from "../../lib/workspace-types";
import { activityRows, type InspectWorkflow } from "./execution-activity";
import { nearbySteps, workflowView, stepSummary } from "./workflow-view";
import { claimRound } from "./claim-forest";
import { StepGlyph, StepState, WorkflowProgress } from "./WorkflowParts";

export function WorkflowMini({ task, detail, pendingApprovals, experts, onInspect, onClose, titleId }: AgentVisualBoardProps & {
  task: TaskSummary; onInspect: InspectWorkflow; onClose: () => void; titleId: string;
}) {
  const { lang } = useI18n();
  const en = lang === "en";
  const overview = useMemo(() => buildTaskVisualOverview(detail, experts, task.status), [detail, experts, task.status]);
  const round = claimRound({ task, detail, swarm: detail?.swarm, overview });
  const approval = pendingApprovals.some(a => a.taskId === task.id);
  const view = workflowView(task, overview, detail, round, round, approval);
  const columns = nearbySteps(view);
  const delegated = detail?.swarm?.tasks.some(t => (t.round ?? 1) === round) && view.nodes.length <= 1;
  const claims = delegated ? activityRows(task, detail) : undefined;
  const live = view.running.length;
  const retry = !approval && view.control?.retryable[0];
  const done = view.status === "completed";
  const planning = view.status === "planning";
  const NoteIcon = retry ? CircleAlert : done ? CheckCircle2 : GitFork;
  const failed = retry && overview.nodeMap[retry];
  const dependents = failed ? view.nodes.filter(n => n.status === "pending" && n.dependsOn.includes(failed.nodeId)).length : 0;
  const caption = approval ? "等待你处理审批" : view.control?.paused ? "已暂停，展开后可继续执行" :
    failed ? failed.title + "未完成" + (dependents ? "，" + dependents + " 个后续步骤等待中" : "，等待处理") :
    done ? "工作流已完成，查看交付内容" :
    planning ? "工作流生成后会显示每一步的执行状态" :
    view.status === "cancelled" ? "任务已取消，保留本轮执行记录" :
    view.status === "interrupted" ? "任务已中断，查看最后一次执行记录" :
    view.status === "failed" && !view.focus ? view.planner?.failureSummary || "任务未完成，查看执行记录" :
    claims ? claims.done + " / " + claims.total + " 个子任务已交付" :
    live > 1 ? live + " 个步骤正在并行执行" :
    view.focus ? view.focus.title + " · " + stepSummary(view.focus, overview.nodeMap) :
    view.status === "queued" ? "等待可用执行名额" : "计划生成后，步骤会自动显示在这里";
  const title = task.title || task.prompt;
  const renderItem = (item: VisualNodeItem) => <button type="button" key={item.nodeId} data-state={item.status}
    aria-label={"查看步骤 · " + item.title} title={item.title} onClick={() => onInspect(item.nodeId)}>
    <span><StepGlyph item={item} size={14} /><b>{item.title}</b>
      {item.status === "running" && !view.control?.paused && <StepState item={item} view={view} iconOnly />}</span>
    {item.status === "running" && !view.control?.paused ?
      <span className="oc-flow-mini-phase">{stepSummary(item, overview.nodeMap)}</span> : <StepState item={item} view={view} />}
  </button>;
  return <>
    <div className="oc-flow-mini-head">
      <Network size={17} aria-hidden /><h2 id={titleId}>{en ? "Execution view" : "执行视图"}</h2>
      <span title={title}>{title}</span>
      <button className="oc-flow-icon" type="button" title="展开工作流" aria-label="放大执行视图" onClick={() => onInspect()}><Maximize2 size={16} /></button>
      <button className="oc-flow-icon" type="button" title="收起执行视图" aria-label="收起执行视图" onClick={onClose}><ChevronUp size={16} /></button>
    </div>
    <div className="oc-flow-mini-progress">
      <WorkflowProgress view={view} />
      <span><Sparkles size={13} />第 {round} 轮</span>
    </div>
    <div className="oc-flow-mini-stage">
      {claims ? <ol>{claims.rows.map(row => <li key={row.id} data-state={row.status}>
        <span>{row.title}</span><small>{{ open: "待认领", claimed: "已认领", running: "执行中", completed: "已交付",
          failed: "失败", cancelled: "已取消", waiting_approval: "待审批", pending: "待执行" }[row.status]}</small>
      </li>)}</ol> : columns.length ? (
        <div className="oc-flow-mini-graph" data-parallel={columns.some(col => col.length > 1)}>
          <div>{columns[0].map(renderItem)}</div>
          {columns[1] && <>
            <svg width="40" height="100%" aria-hidden viewBox="0 0 40 132" preserveAspectRatio="none">
              {columns[0].flatMap((parent, i) => columns[1].map((child, j) => {
                if (!child.dependsOn.includes(parent.nodeId)) return null;
                const y = columns[0].length === 1 ? 66 : 30 + i * 72, v = columns[1].length === 1 ? 66 : 30 + j * 72;
                return <g key={i + "-" + j} data-state={child.status}>
                  <path d={`M0 ${y} C20 ${y} 20 ${v} 40 ${v}`} />
                  {v === y && <path d={`M18 ${v - 3}l3 3 -3 3`} />}
                </g>;
              }))}
            </svg>
            <div>{columns[1].map(renderItem)}</div>
          </>}
        </div>
      ) : planning ? <div className="oc-flow-mini-plan" role="status">
        <strong><Sparkles size={17} />Agent 正在编写工作流</strong>
        <p>根据任务生成每步指令、分工和依赖关系。</p>
        <span><LoaderCircle size={14} className="motion-safe:animate-spin" />{view.planner?.modelRetry ? "正在重试规划" : "正在安排执行顺序"}</span>
      </div> : <div className="oc-flow-empty">
        {view.live && <LoaderCircle size={19} className="motion-safe:animate-spin" />}
        {!detail?.loaded ? "正在同步执行事件…" : view.live ? "正在安排执行步骤…" :
          view.status === "queued" ? "任务已排队" : view.planner?.failureSummary || "本轮没有可展示的步骤"}
      </div>}
    </div>
    <div className="oc-flow-mini-caption" data-tone={view.status}><NoteIcon size={15} /><span title={caption}>{caption}</span></div>
    <div className="oc-flow-mini-bottom">
      <button type="button" className="oc-flow-link" title="查看协作" onClick={() => onInspect()}>
        <Network size={14} />{approval ? "查看审批" : claims ? "查看认领图" : "查看完整流程图"}
      </button>
      <button type="button" className="oc-flow-btn is-primary"
        onClick={() => done ? onInspect(undefined, "result") : retry ? onInspect(retry, "edit") : onInspect()}>
        {done ? <><Monitor size={14} />查看预览</> : retry ? <><PencilLine size={14} />修改并重试</> :
          <><Maximize2 size={14} />展开工作流</>}
      </button>
    </div>
  </>;
}
