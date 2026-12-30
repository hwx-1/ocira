import React, { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, CheckCircle2, ChevronRight, CircleAlert, FileDiff, Info, PencilLine, RefreshCcw, Search, X } from "lucide-react";
import type { ExpertConfig } from "@myagent/protocol-sdk";
import { getFinalAnswer, getNodeResultText, type TaskDetail, type TaskSummary } from "../../lib/workspace-types";
import { parseGeneratedAssets } from "../../lib/generated-assets";
import { DocumentCards } from "../thread/DocumentCards";
import { GeneratedAssetCards } from "../thread/GeneratedAssetCards";
import { Markdown } from "../thread/Markdown";
import { classifyToolLabel } from "../thread/activity-model";
import { TaskNodeDetailDrawer } from "./TaskNodeDetailDrawer";
import type { VisualNodeItem, VisualOverview } from "./agent-visual-model";
import type { WorkflowCommands } from "./workflow-commands";
import { ordinal, startCondition, type WorkflowView } from "./workflow-view";
import type { LogEntry } from "./workflow-log";
import { SkipButton, StatusLabel, StepGlyph, StepState } from "./WorkflowParts";
import { WorkflowOperations } from "./WorkflowOperations";
import { ExecutionAvatar } from "./ExecutionAvatar";
import { createDraft, FailureNote, WorkflowStepEditor, type StepDraft } from "./WorkflowStepEditor";

export type Pane = { kind: "log" | "result"; id?: undefined } | { kind: "step" | "raw" | "edit"; id: string };

interface Props {
  floating?: boolean;
  pane: Pane;
  view: WorkflowView;
  overview: VisualOverview;
  task: TaskSummary;
  experts: ExpertConfig[];
  detail?: TaskDetail;
  entries: LogEntry[];
  commands: WorkflowCommands;
  drafts: Map<string, StepDraft>;
  onPane: (pane?: Pane) => void;
  onReviewApprovals?: () => void;
  onOpenChanges?: () => void;
}

function Result({ view, task, detail, onOpenChanges }: Pick<Props, "view" | "task" | "detail" | "onOpenChanges">) {
  const result = getFinalAnswer(detail, view.round) || (view.focus?.status === "completed" ? getNodeResultText(view.focus.node) : "");
  const { body, assets } = parseGeneratedAssets(result);
  const files = detail?.items.flatMap(item =>
    item.kind === "artifact" && (item.round ?? 1) === view.round ? [item.artifact] : []) ?? [];
  return <>
    <div className="oc-flow-drawer-body">
      <section className="oc-flow-note" data-tone={view.status}>
        <strong><StatusLabel state={view.status} />{view.completed} / {view.nodes.length} 步完成</strong>
        <p>{task.title || task.prompt}</p>
      </section>
      {files.length > 0 && <DocumentCards files={files} />}
      {assets.length > 0 && <GeneratedAssetCards assets={assets} projectPath={task.worktreePath || task.workspacePath} variant="compact" />}
      {body ? <div className="oc-flow-output"><Markdown text={body} /></div>
        : !assets.length && !files.length && <p className="oc-flow-muted">本轮没有单独的交付文件或结果文本。</p>}
    </div>
    {onOpenChanges && <div className="oc-flow-drawer-footer">
      <button type="button" className="oc-flow-btn is-primary" onClick={onOpenChanges}><FileDiff size={16} />查看项目变更</button>
    </div>}
  </>;
}

function StepInfo({ item, view, overview, detail, commands, entries, onPane, onOpenChanges, onReviewApprovals, floating }: Props & { item: VisualNodeItem }) {
  const [confirm, setConfirm] = useState(false);
  const { node, nodeId } = item;
  const action = view.actionFor(item);
  const retry = action === "retry";
  const change = node.revision;
  const plan = detail?.items.find(item => item.kind === "plan" && item.plan.nodes.some(n => n.id === nodeId));
  const original = plan?.kind === "plan" && plan.plan.nodes.find(n => n.id === nodeId)?.instruction;
  const links = (ids: string[], title: string) => {
    const related = ids.map(id => overview.nodeMap[id]).filter(Boolean);
    return related.length ? <section>
      <h4>{title}</h4>
      <div className="oc-flow-relations">{related.map(step =>
        <button type="button" key={step.nodeId} onClick={() => onPane({ kind: "step", id: step.nodeId })}>
          <StepState item={step} view={view} iconOnly />
          <span>{ordinal(view.positions.get(step.nodeId) ?? 0)}　{step.title}</span>
          <StepState item={step} view={view} /><ChevronRight size={15} />
        </button>)}</div>
    </section> : null;
  };
  const actions = entries.filter(entry => entry.nodeId === item.nodeId).slice(-4);
  const latest = item.latestPhase || actions.at(-1)?.label;
  const operation = latest && classifyToolLabel(latest);
  const showActivity = floating && item.status === "running" && latest && latest !== item.title && latest !== node.instruction;
  const output = item.status === "completed" ? getNodeResultText(node).replace(/\[VERIFY_(?:PASSED|FAILED)\]/g, "").trim() : "";
  return <>
    <div className="oc-flow-drawer-body">
      {item.status === "failed" && !node.recoveredBy && <FailureNote item={item} />}
      {change && <section className="oc-flow-note" data-tone={change.state === "missed" ? "warning" : change.state === "queued" ? "running" : "completed"}
        role="status">
        <strong>{change.state === "applied" ? <CheckCircle2 size={16} /> : <Info size={16} />}
          {change.state === "missed" ? "步骤已结束，修改未采用" : change.state === "queued" ? "已发送，等待 Agent 接收" :
            item.status === "pending" ? "已保存，等待这一步开始" : "已采用新指令"}
        </strong>
        <p>{change.state === "applied" ? "指令 v" + (change.revision + 1) + " 仅适用于此步骤。" : change.instruction}</p>
      </section>}
      {node.attempt && <section className="oc-flow-note" data-tone="running">
        <strong><RefreshCcw size={15} />第 {node.attempt} 次尝试</strong>
        <p>保留已完成步骤的结果。{node.previousRuns?.at(-1)?.failureSummary}</p>
      </section>}
      {node.instruction && <section>
        {(!floating || change) && <h4>步骤指令<span>{change?.state === "applied" ? "你的修改" : node.planSource === "agent" ? "由 Agent 生成" : ""}</span></h4>}
        <p className="oc-flow-text">{node.instruction}</p>
        {original && node.instruction !== original && <details><summary>查看原指令</summary><p className="oc-flow-text">{original}</p></details>}
      </section>}
      {showActivity && <div className="oc-flow-current-operation" aria-label="当前操作">
        {operation && operation.category === "command" && operation.target ? operation.target : latest}
      </div>}
      {output && <section><h4>步骤结果</h4>
        <div className="oc-flow-output"><Markdown text={output.length > 600 ? output.slice(0, 600) + "…" : output} /></div>
      </section>}
      {item.status === "pending" && <section className="oc-flow-note" data-tone="running">
        <strong><Info size={16} />开始条件</strong><p>{startCondition(item, view, overview.nodeMap)}</p>
      </section>}
      {item.status === "waiting_approval" && onReviewApprovals && <button type="button" className="oc-flow-btn" onClick={onReviewApprovals}>查看并处理审批</button>}
      {!floating && actions.length > 0 && <section><h4>最近记录<span>{item.phaseCount > 0 ? item.phaseCount + " 次操作" : ""}</span></h4>
        <div className="oc-flow-recent">{actions.map((entry, i) =>
          <div key={i}><StatusLabel state={entry.state} iconOnly /><span>{entry.verb}　{entry.label}</span></div>)}</div>
      </section>}
      {links(item.dependsOn, node.repairOf ? "触发修复的步骤" : "前置步骤")}
      {links(item.dependents, "下游步骤")}
      <button type="button" className="oc-flow-link" onClick={() => onPane({ kind: "raw", id: nodeId })}>
        <ArrowUpRight size={15} />查看完整输出和操作明细
      </button>
      {onOpenChanges && <button type="button" className="oc-flow-link" onClick={onOpenChanges}><FileDiff size={15} />查看项目变更</button>}
      {retry && (confirm ? <section className="oc-flow-note" data-tone="warning">
        <strong><CircleAlert size={16} />结束本轮的所有失败重试？</strong>
        <p>依赖失败步骤的后续步骤将跳过。已启动的独立分支会继续运行。</p>
        <div className="oc-flow-suggest-actions">
          <button className="oc-flow-link" type="button" onClick={() => setConfirm(false)}>返回</button>
          <button className="oc-flow-link" type="button" disabled={commands.busy} onClick={() => void commands.send("finish")}>确认结束重试</button>
        </div>
      </section> : <button type="button" className="oc-flow-link is-muted" onClick={() => setConfirm(true)}>结束本轮重试</button>)}
    </div>
    <div className="oc-flow-drawer-footer">
      <SkipButton item={item} view={view} commands={commands} className="oc-flow-btn" />
      {retry && <button type="button" className="oc-flow-btn" disabled={commands.busy} onClick={() => void commands.send({ item })}>
        <RefreshCcw size={15} />原样重试
      </button>}
      {action ? <button type="button" className="oc-flow-btn is-primary" disabled={commands.busy}
        onClick={() => onPane({ kind: "edit", id: nodeId })}><PencilLine size={16} />修改这一步</button> :
        <button type="button" className="oc-flow-btn is-primary oc-flow-return" onClick={() => onPane()}><ArrowLeft size={15} />返回工作流</button>}
    </div>
  </>;
}

function EditPane({ item, ...props }: Props & { item: VisualNodeItem }) {
  const { drafts, view, commands, onPane } = props;
  const [draft, setDraft] = useState(() => drafts.get(item.nodeId) ?? createDraft(item, view));
  const visible = useRef(true);
  useEffect(() => {
    visible.current = true;
    return () => { visible.current = false; };
  }, []);
  const back = () => onPane({ kind: "step", id: item.nodeId });
  return <WorkflowStepEditor item={item} view={view} commands={commands} draft={draft}
    onChange={value => { drafts.set(item.nodeId, value); setDraft(value); }}
    onBack={() => { drafts.delete(item.nodeId); back(); }}
    onSent={() => {
      if (drafts.get(item.nodeId) === draft) drafts.delete(item.nodeId);
      if (visible.current) back();
    }} />;
}

export function WorkflowDrawer(props: Props) {
  const { pane, view, overview, onPane, commands, entries, floating } = props;
  const [searching, setSearching] = useState(false);
  const toggleSearch = useRef<HTMLButtonElement>(null);
  const item = pane.id && overview.nodeMap[pane.id];
  const close = useRef<HTMLButtonElement>(null);
  const back = () => onPane(item && (pane.kind === "edit" || pane.kind === "raw") ? { kind: "step", id: item.nodeId } : undefined);
  useEffect(() => {
    if (pane.kind !== "edit") close.current?.focus({ preventScroll: true });
  }, [pane.kind, pane.id]);
  const title = { step: item && item.status === "failed" ? "查看原因" : "步骤详情", edit: "修改步骤",
    log: floating ? "执行记录" : "全部记录", raw: "操作明细", result: "交付预览" }[pane.kind];
  if (pane.kind === "raw" && item) return <div className="oc-flow-drawer is-raw">
    <TaskNodeDetailDrawer item={item} nodeMap={overview.nodeMap} expert={props.experts.find(expert => expert.id === item.expertId)}
      projectPath={props.task.worktreePath || props.task.workspacePath} onReviewApprovals={props.onReviewApprovals}
      onOpenChanges={props.onOpenChanges} onSelectNode={id => onPane({ kind: "step", id })} onClose={back} compact />
  </div>;
  return <aside className="oc-flow-drawer" aria-label={title} data-pane={pane.kind}
    onKeyDown={event => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing || event.defaultPrevented) return;
      event.preventDefault(); event.stopPropagation();
      if (searching) {
        setSearching(false);
        toggleSearch.current?.focus();
      } else back();
    }}>
    <div className="oc-flow-drawer-top">
      {pane.kind === "edit" && <button type="button" className="oc-flow-icon" aria-label="返回步骤详情" onClick={back}><ArrowLeft size={17} /></button>}
      <h3>{title}</h3>
      {floating && pane.kind === "log" && <button ref={toggleSearch} type="button" className="oc-flow-icon"
        aria-label="筛选执行记录" aria-expanded={searching} onClick={() => setSearching(!searching)}><Search size={16} /></button>}
      <button type="button" ref={close} className="oc-flow-icon" aria-label="关闭侧栏" onClick={() => onPane()}><X size={18} /></button>
    </div>
    {commands.error && <div className="oc-flow-error" role="alert">{commands.error}</div>}
    {item && <div className="oc-flow-identity">
      {floating ? <ExecutionAvatar id={item.expertId} size={28} /> : <StepGlyph item={item} size={22} />}
      <div><strong title={item.title}>{!floating && ordinal(view.positions.get(item.nodeId) ?? 0) + "　"}{item.title}</strong>
        <p title={item.agentName}>{item.agentName}{(!floating || item.node.revision) && "　·　指令 v" + ((item.node.revision?.revision ?? 0) + 1)}</p></div>
      <StepState item={item} view={view} />
    </div>}
    {item && pane.kind === "edit" && <EditPane {...props} item={item} key={item.nodeId} />}
    {item && pane.kind === "step" && <StepInfo {...props} item={item} key={item.nodeId} />}
    {pane.kind === "log" && <WorkflowOperations entries={entries} live={view.live} drawer compact={floating} searching={searching}
      onSelect={id => onPane({ kind: "step", id })} />}
    {pane.kind === "result" && <Result {...props} />}
  </aside>;
}
