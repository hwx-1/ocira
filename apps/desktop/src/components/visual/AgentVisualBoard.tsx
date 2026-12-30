import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity, ArrowLeft, CheckCircle2, ChevronRight, Circle, CircleAlert, CircleX, GitFork, LayoutList, Loader2,
  Monitor, MonitorCheck, Network, Pause, Play, Search, ShieldAlert, ShieldCheck, SlidersHorizontal, Sparkles, X
} from "lucide-react";
import type { ExpertConfig } from "@myagent/protocol-sdk";
import type { ApprovalItem, TaskDetail, TaskSummary } from "../../lib/workspace-types";
import { canGrantConversation } from "../../lib/decision-queue";
import { ChoiceField } from "../Controls";
import { EphemeralSwarmCard } from "../EphemeralSwarmCard";
import { ApprovalCard } from "../TaskThread";
import { DecisionContext } from "./DecisionCard";
import { AgentClaimMap } from "./AgentClaimMap";
import { buildClaimForest, claimRound } from "./claim-forest";
import { buildTaskVisualOverview, type VisualNodeItem, type VisualStage, type VisualNodeStatus } from "./agent-visual-model";
import { executionAttention, nodeActivity, pendingTaskApprovals } from "./execution-attention";
import { matchesExecutionNode, type ExecutionFilter } from "./execution-controls";
import { WorkflowCanvas } from "./WorkflowCanvas";
import type { ExecutionFocus } from "./execution-activity";
import { WorkflowDrawer, type Pane } from "./WorkflowDrawer";
import { WorkflowFooter } from "./WorkflowFooter";
import { WorkflowProgress, useFlowClock } from "./WorkflowParts";
import { WorkflowAgents } from "./WorkflowAgents";
import type { StepDraft } from "./WorkflowStepEditor";
import { useWorkflowCommands } from "./workflow-commands";
import { workflowView } from "./workflow-view";
import { workflowLog } from "./workflow-log";
import "./workflow.css";

type BoardViewMode = "graph" | "agents" | "cards";

const STATUS_LABEL: Record<VisualNodeStatus, string> = {
  pending: "未开始",
  unconfirmed: "未确认",
  running: "执行中",
  waiting_approval: "待审批",
  completed: "已完成",
  failed: "失败"
};

const STATUS_CHIP: Record<VisualNodeStatus, string> = {
  pending: "bg-active text-fg-muted",
  unconfirmed: "bg-active text-fg-muted",
  running: "bg-blue/10 text-blue",
  waiting_approval: "bg-amber-bg text-amber",
  completed: "bg-green-bg text-green",
  failed: "bg-red-bg text-red"
};

export interface AgentVisualBoardProps {
  task: TaskSummary | null;
  detail: TaskDetail | undefined;
  experts: ExpertConfig[];
  pendingApprovals: ApprovalItem[];
  approvalBusy?: Record<string, "approve" | "reject">;
  onReplyToTask?: () => void;
  onResolve?: (approvalId: string, approved: boolean, feedback?: string) => void;
  onOpenChanges?: () => void;
  onOpenComputerWindow?: () => void;
  /** 返回主对话视图 */
  onBackToChat?: () => void;
  /** 从对话流点击某节点跳转过来时，自动选中并展开该任务详情 */
  focusNodeRequest?: ExecutionFocus | null;
  /** 在右侧窄 Dock 面板中展示时开启紧凑布局 */
  compact?: boolean;
  floating?: boolean;
  windowHeader?: { handle: React.HTMLAttributes<HTMLElement>; controls: React.ReactNode };
  drafts?: Map<string, StepDraft>;
}

export function AgentVisualBoard(props: AgentVisualBoardProps) {
  return props.task ? <ExecutionBoard key={props.task.id} {...props} task={props.task} /> :
    <div className="oc-flow-empty"><Network size={22} />选择任务对话，查看执行步骤和协作进度。</div>;
}

const filters = [
  ["all", "全部"], ["active", "进行中"], ["approval", "待审批"], ["completed", "已完成"], ["failed", "失败"]
] as const;

function ExecutionBoard({
  task, detail, experts, pendingApprovals, approvalBusy, onResolve, onReplyToTask,
  onOpenChanges, onOpenComputerWindow, onBackToChat, focusNodeRequest, compact = false, floating = false, windowHeader, drafts
}: AgentVisualBoardProps & { task: TaskSummary }) {
  const [preferredMode, setMode] = useState<BoardViewMode | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [statusFilter, setStatus] = useState<ExecutionFilter>("all");
  const [query, setQuery] = useState("");
  const [roundFilter, setRound] = useState<number | null>(null);
  const [pane, setPane] = useState<Pane>();
  const localDrafts = useRef(new Map<string, StepDraft>());
  const search = useRef<HTMLInputElement>(null);
  const filterButton = useRef<HTMLButtonElement>(null);
  const approvalDisclosure = useRef<HTMLDetailsElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const decisions = React.useContext(DecisionContext);
  const [reviewId, setReviewId] = useState<string>();
  const [reviewInComposer, setReviewInComposer] = useState(false);
  const appliedFocus = useRef<number | undefined>(undefined);
  const source = useRef<HTMLElement | null>(null);
  const main = useRef<HTMLDivElement>(null);
  const overview = useMemo(() => buildTaskVisualOverview(detail, experts, task.status), [detail, experts, task.status]);
  const current = claimRound({ task, detail, overview, swarm: detail?.swarm });
  const approvals = pendingTaskApprovals(task.id, pendingApprovals);
  const rounds = [...new Set([current, ...overview.rounds, ...detail?.swarm?.tasks.map(t => t.round ?? 1) ?? []])].sort((a, b) => b - a);
  const round = roundFilter && rounds.includes(roundFilter) ? roundFilter : current;
  const view = useMemo(() => workflowView(task, overview, detail, round, current, approvals.length > 0),
    [task, overview, detail, round, current, approvals.length]);
  const commands = useWorkflowCommands(task.id, view);
  const now = useFlowClock(view.live);
  const hasDelegation = Boolean(detail?.swarm?.tasks.some(t => (t.round ?? 1) === round) ||
    detail?.swarm?.agents.some(agent => (agent.round ?? 1) === round));
  const mode = preferredMode ?? (floating && hasDelegation && view.nodes.length <= 1 ? "agents" : "graph");
  const forest = useMemo(() => mode === "agents" && hasDelegation ? buildClaimForest({
    task, overview, swarm: detail?.swarm, detail, query, round, filter: statusFilter
  }) : undefined, [mode, hasDelegation, task, overview, detail, query, round, statusFilter]);
  const entries = useMemo(() => workflowLog(view, detail), [view, detail]);
  const stages = useMemo(() => overview.stages.filter(stage => stage.round === round)
    .map(stage => ({ ...stage, nodes: stage.nodes.filter(node => matchesExecutionNode(node, statusFilter, round, query)) }))
    .filter(stage => stage.nodes.length), [overview, round, statusFilter, query]);
  const visible = stages.flatMap(stage => stage.nodes);
  const filtered = Boolean(query || statusFilter !== "all");
  const showFilters = filterOpen || filtered || (!floating && mode !== "agents");
  const reset = () => { setQuery(""); setStatus("all"); };
  const showSearch = () => {
    setReviewId(undefined);
    setFilterOpen(true);
    requestAnimationFrame(() => search.current?.focus());
  };
  const navigate = (next?: Pane) => {
    setReviewId(undefined);
    if (next && !pane && document.activeElement instanceof HTMLElement) source.current = document.activeElement;
    if (next?.id && round !== overview.nodeMap[next.id]?.round) setRound(overview.nodeMap[next.id]?.round ?? null);
    commands.clearError();
    setPane(next);
    if (!next && pane) requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      const trigger = source.current?.isConnected ? source.current : main.current?.closest<HTMLElement>("[data-execution-overlay]");
      trigger?.focus({ preventScroll: true });
    });
  };
  const select = (id: string, edit = false) => navigate({ kind: edit ? "edit" : "step", id });
  const chooseRound = (next: number) => {
    setRound(next === current ? null : next);
    navigate();
    reset();
  };
  useEffect(() => {
    const request = focusNodeRequest;
    if (!request || appliedFocus.current === request.nonce) return;
    if (request.target !== "result" && !overview.nodeMap[request.nodeId]) return;
    appliedFocus.current = request.nonce;
    setReviewId(undefined);
    reset();
    setMode("graph");
    if (request.target === "result") {
      setRound(null);
      setPane({ kind: "result" });
      return;
    }
    setRound(overview.nodeMap[request.nodeId].round);
    setPane({ kind: request.target ?? "step", id: request.nodeId });
  }, [focusNodeRequest, overview.nodeMap]);
  const drawer = pane && (!pane.id || overview.nodeMap[pane.id]) ? pane : undefined;
  const needsAttention = !view.historical && (approvals.length > 0 ||
    task.status === "waiting_input" || view.nodes.some(node => node.status === "waiting_approval") ||
    Boolean(!view.control && view.failed) || hasDelegation && !view.nodes.length);
  const toolbarApprovals = floating && needsAttention && approvals.length > 0;
  const boardApprovals = reviewInComposer ? approvals.filter(a => !canGrantConversation(a)) : approvals;
  const reviewing = toolbarApprovals && !!reviewId && reviewId === boardApprovals[0]?.approvalId;
  const openApprovals = () => {
    // One composer pager owns the file and command requests for this task.
    // Keep specialized actions and standalone board reviews accessible here.
    const separate = approvals.filter(a => !canGrantConversation(a));
    const inComposer = approvals.some(a => decisions?.reviewTargets?.get(a.approvalId)?.(!separate.length));
    if (inComposer && !separate.length) return;
    setReviewInComposer(inComposer);
    setReviewId((inComposer ? separate : approvals)[0].approvalId);
    reviewButton.current?.focus({ preventScroll: true });
  };
  const waiting = !detail?.loaded || task.status === "queued" || view.status === "planning" || view.live && !view.nodes.length;
  const toggleSearch = () => {
    if (showFilters) { reset(); setFilterOpen(false); }
    else showSearch();
  };
  const switchMode = (next: BoardViewMode) => {
    setMode(next);
    if (main.current) main.current.scrollTop = 0;
    navigate();
  };

  return <div className="oc-flow-root oc-flow-workspace" data-drawer={Boolean(drawer)} data-floating={floating}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.defaultPrevented) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f" &&
          !(event.target as Element).closest(".oc-flow-drawer")) {
        event.preventDefault(); event.stopPropagation(); showSearch();
      }
      if (event.key === "Escape" && reviewing) {
        event.preventDefault(); event.stopPropagation();
        setReviewId(undefined);
        reviewButton.current?.focus({ preventScroll: true });
        return;
      }
      if (event.key === "Escape" && (drawer || filterOpen || filtered)) {
        event.preventDefault(); event.stopPropagation();
        if (drawer) navigate(); else {
          reset();
          setFilterOpen(false);
          filterButton.current?.focus({ preventScroll: true });
        }
      }
    }}>
    <div className="oc-flow-primary">
      <header className={windowHeader ? "oc-flow-toolbar oc-flow-titlebar" : "oc-flow-toolbar"} {...windowHeader?.handle}>
        {onBackToChat && !floating && <button type="button" className="oc-flow-icon" aria-label="返回对话" onClick={onBackToChat}><ArrowLeft size={16} /></button>}
        {!floating && <h2><Network size={20} />{drawer ? mode === "agents" ? "Agent 认领图" : "协作流程图" : "执行视图"}</h2>}
        {(floating || !drawer) && <nav className="oc-flow-tabs" aria-label="执行视图模式">
          <button type="button" aria-label="协作流程图" aria-pressed={mode === "graph"} onClick={() => switchMode("graph")}><Network size={15} />协作流程图</button>
          <button type="button" aria-label="Agent 认领图" aria-pressed={mode === "agents"} onClick={() => switchMode("agents")}><GitFork size={15} />Agent 认领图</button>
          {!floating && <button type="button" aria-pressed={mode === "cards"} onClick={() => switchMode("cards")}><LayoutList size={15} />卡片</button>}
        </nav>}
        <div className="oc-flow-toolbar-actions">
          {onOpenComputerWindow && (Boolean(detail?.computerActions?.length) || approvals.some(a => a.actionType.startsWith("computer."))) &&
            <button type="button" className="oc-flow-btn" onClick={onOpenComputerWindow}><Monitor size={15} />操控小窗</button>}
          {toolbarApprovals ? (
            <button type="button" ref={reviewButton} className="oc-flow-btn oc-flow-approval-toggle"
              title="查看待审批操作" aria-label={`查看 ${approvals.length} 项待审批`} aria-expanded={reviewing}
              onClick={() => {
                if (drawer) navigate();
                if (reviewing) setReviewId(undefined);
                else openApprovals();
              }}>
              <ShieldAlert size={15} />待审批 · {approvals.length}
            </button>
          ) : <WorkflowProgress view={view} now={floating || drawer ? undefined : now} />}
          {floating && <div className="oc-flow-header-round" title={view.sourceLabel}>
            {rounds.length > 1 ? <ChoiceField aria-label="筛选执行轮次" value={String(round)}
              options={rounds.map(n => [String(n), "第 " + n + " 轮"] as const)}
              onChange={value => chooseRound(Number(value))} /> : <span>第 {round} 轮</span>}
          </div>}
          {!drawer && view.status === "completed" && <button type="button" className="oc-flow-btn is-primary"
            onClick={() => navigate({ kind: "result" })}><MonitorCheck size={15} />查看预览</button>}
          {!drawer && view.status === "attention" && view.focus && <button type="button" className="oc-flow-btn"
            onClick={() => select(view.focus!.nodeId)}><CircleAlert size={15} />处理异常</button>}
          {view.control && (view.control.paused || !drawer && !view.control.retryable.length) && <button
            type="button" disabled={commands.busy} className={"oc-flow-btn" + (view.control.paused ? " is-primary" : "")}
            title={view.control.paused ? "继续执行剩余步骤" : "在下一次操作前暂停，已发出的请求不会撤回"}
            onClick={() => void commands.send(view.control?.paused ? "resume" : "pause")}>
            {view.control.paused ? <><Play size={14} />继续执行</> : <><Pause size={14} />暂停</>}
          </button>}
          {floating && <button type="button" className="oc-flow-icon oc-flow-log-trigger"
            title="执行记录" aria-label="执行记录" aria-expanded={drawer?.kind === "log"}
            onClick={() => navigate(drawer?.kind === "log" ? undefined : { kind: "log" })}>
            <Activity size={16} /><span>执行记录</span>
          </button>}
          {floating && !drawer && <button type="button" ref={filterButton} className="oc-flow-icon" aria-label="筛选与搜索" aria-expanded={showFilters && !reviewing}
            onClick={toggleSearch} title="筛选与搜索 (Ctrl / ⌘ F)"><SlidersHorizontal size={16} /></button>}
        </div>
        {windowHeader && <div className="oc-flow-window-actions">{windowHeader.controls}</div>}
      </header>
      {reviewing && <div className="oc-flow-approval-list" role="region" aria-label="待审批操作">
        <ApprovalList approvals={boardApprovals} approvalBusy={approvalBusy} onResolve={onResolve} />
      </div>}
      {showFilters && !reviewing && <div className="oc-flow-filters">
        <label className="oc-field flex min-w-[136px] flex-1 items-center gap-2 rounded-lg px-2.5 py-1.5">
          <Search size={14} />
          <input aria-label="搜索执行节点" ref={search} className="oc-field-inner min-w-0 flex-1 text-xs text-fg"
            value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索步骤、Agent 或操作"
            onKeyDown={event => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (forest) main.current?.querySelector<HTMLButtonElement>("ol:not([hidden]) > li > button.oc-claim-leaf")?.focus();
              else if (visible[0]) select(visible[0].nodeId);
            }} />
        </label>
        <ChoiceField aria-label="筛选执行状态" value={statusFilter} options={filters} onChange={value => setStatus(value as ExecutionFilter)} />
        {rounds.length > 1 && <ChoiceField aria-label="选择执行轮次" value={String(round)}
          options={rounds.map(n => [String(n), "第 " + n + " 轮"] as const)} onChange={value => chooseRound(Number(value))} />}
        <span>{forest ? forest.groups.reduce((sum, group) => sum + group.branches.length, 0) + " 条分支" :
          visible.length + " / " + view.nodes.length + " 个步骤"}</span>
        {filtered && <button className="oc-flow-link" type="button" onClick={reset}>清除筛选</button>}
        {floating && <button className="oc-flow-icon" type="button" aria-label="关闭筛选" onClick={toggleSearch}><X size={15} /></button>}
      </div>}
      {commands.error && !drawer && <div className="oc-flow-error" role="alert">{commands.error}</div>}
      {detail?.syncError && <div className="oc-flow-error" role="alert">{detail.syncError}</div>}
      {needsAttention && !toolbarApprovals && <div className="oc-flow-attention">
        <ExecutionAttention compactMap={mode === "agents"} task={task} overview={overview} detail={detail} approvals={approvals}
          approvalDisclosure={approvalDisclosure} approvalBusy={approvalBusy} onResolve={onResolve} onReplyToTask={onReplyToTask}
          onFocusNode={select} onViewHandoffs={() => { reset(); switchMode("agents"); }} />
      </div>}
      {!floating && mode !== "agents" && detail?.swarm && hasDelegation && <div className="oc-flow-attention">
        <EphemeralSwarmCard key={task.id} taskId={task.id} swarm={detail.swarm} detail={detail} defaultOpen />
      </div>}
      <div className="oc-flow-main" ref={main} data-mode={mode} inert={reviewing}>
        {detail?.loaded && mode === "agents" && (hasDelegation || view.nodes.length > 0) ? (
          forest ? <AgentClaimMap key={task.id} forest={forest} detail={detail} task={task} swarm={detail.swarm}
            overview={overview} selectedNodeId={drawer?.id ?? null} onSelectNode={select}
            query={query} round={round} filter={statusFilter} /> :
          <WorkflowAgents items={visible} view={view} overview={overview} onSelect={select} />
        ) : !detail?.loaded || !view.nodes.length ? (
          <div className="oc-flow-empty" role="status">
            {waiting ? <Loader2 size={26} className="motion-safe:animate-spin" /> : <Sparkles size={25} />}
            <strong>{!detail?.loaded ? "正在同步执行事件…" : task.status === "queued" ? "任务已排队" :
              view.status === "planning" ? "Agent 正在生成工作流" : view.live ? "等待执行计划" :
              view.planner?.failureSummary || "本轮没有可展示的步骤"}</strong>
            {view.live && <p>计划生成后会显示步骤、分支和依赖关系。</p>}
            {hasDelegation && <button className="oc-flow-link" type="button" onClick={() => switchMode("agents")}>查看认领图</button>}
          </div>
        ) : mode === "cards" ? (
          <TaskCardWall stages={stages} nodeMap={overview.nodeMap} selectedNodeId={drawer?.id ?? null}
            onSelectNode={select} compact={compact} showRoundLabel={rounds.length > 1} />
        ) : <WorkflowCanvas key={round} floating={floating} commands={commands} stages={stages} overview={overview} view={view} now={now} rounds={rounds}
          selectedNodeId={drawer?.id} onSelectNode={select} onClear={reset} onRound={chooseRound} />}
      </div>
      {!floating && <WorkflowFooter view={view} entries={entries} overview={overview} commands={commands} onPane={navigate} pane={drawer} />}
    </div>
    {drawer && <WorkflowDrawer key={drawer.kind + drawer.id} pane={drawer} task={task} view={view} overview={overview} floating={floating}
      detail={detail} experts={experts} entries={entries} commands={commands} drafts={drafts ?? localDrafts.current} onPane={navigate}
      onOpenChanges={onOpenChanges} onReviewApprovals={approvals.length ? () => {
        navigate();
        if (toolbarApprovals) {
          openApprovals();
        } else if (approvalDisclosure.current) {
          approvalDisclosure.current.open = true;
          approvalDisclosure.current.querySelector("summary")?.focus();
        }
      } : undefined} />}
  </div>;
}

function ApprovalList({ approvals, approvalBusy, onResolve }: {
  approvals: ApprovalItem[];
  approvalBusy?: AgentVisualBoardProps["approvalBusy"];
  onResolve?: AgentVisualBoardProps["onResolve"];
}) {
  return approvals.map(approval => onResolve ? <ApprovalCard key={approval.approvalId}
    item={{ kind: "approval", approval }} pending busy={approvalBusy?.[approval.approvalId]} onResolve={onResolve} />
    : <p className="m-0 whitespace-pre-wrap text-xs text-fg" key={approval.approvalId}>{approval.summary}</p>);
}

function ExecutionAttention({
  compactMap, task, overview, detail, approvals, approvalDisclosure, approvalBusy, onResolve, onReplyToTask, onFocusNode, onViewHandoffs
}: {
  compactMap: boolean;
  task: TaskSummary;
  overview: ReturnType<typeof buildTaskVisualOverview>;
  detail?: TaskDetail;
  approvals: ApprovalItem[];
  approvalDisclosure: React.RefObject<HTMLDetailsElement | null>;
  approvalBusy?: AgentVisualBoardProps["approvalBusy"];
  onResolve?: AgentVisualBoardProps["onResolve"];
  onReplyToTask?: () => void;
  onFocusNode: (id: string) => void;
  onViewHandoffs: () => void;
}) {
  const { round, nodes, handoffs, failed, blocker, workerFailure, running, activeHandoff } =
    executionAttention(task, overview, detail?.swarm?.tasks ?? []);
  const completedNodes = nodes.filter(node => node.status === "completed").length;
  const completedHandoffs = handoffs.filter(item => item.status === "completed").length;
  const firstBlockingNode = blocker ?? failed;
  const handoffState = activeHandoff ? {
    open: "已派发 · 待认领", claimed: "已认领 · 等待执行", running: "正在执行",
    completed: "已完成", failed: "执行失败", cancelled: "已取消"
  }[activeHandoff.status] : "";
  const taskState = {
    queued: "任务已排队", running: "任务运行中", completed: "任务已结束",
    failed: "任务失败", cancelled: "任务已取消", interrupted: "任务已中断", waiting_input: "等待你的回复"
  }[task.status];
  const buttonClass = "shrink-0 rounded-md px-1.5 py-1 text-[11px] font-medium text-blue hover:bg-hover focus-visible:outline-2";
  return (
    <section aria-label="执行概览与下一步" className={compactMap ? "shrink-0 px-3 pb-1" : "shrink-0 px-4 pb-3"}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-fg-muted" data-execution-summary>
        <span className="font-semibold text-fg">{taskState}</span>
        {(round > 1 || nodes.length > 0 || handoffs.length > 0) && <span>第 {round} 轮</span>}
        {nodes.length > 0 && <span className="tabular-nums">{completedNodes}/{nodes.length} 个节点已完成</span>}
        {handoffs.length > 0 && <span className="tabular-nums">{completedHandoffs}/{handoffs.length} 个子任务已交付</span>}
      </div>
      {approvals.length > 0 ? (
        <details ref={approvalDisclosure} className="mt-1.5 rounded-lg bg-amber-bg px-2.5 py-1.5">
          <summary className="cursor-pointer text-[12px] font-semibold text-amber">
            {onResolve ? "查看并处理" : "查看"} {approvals.length} 项待审批
          </summary>
          <div className="mt-1.5 grid max-h-52 gap-1.5 overflow-auto">
            <ApprovalList approvals={approvals} approvalBusy={approvalBusy} onResolve={onResolve} />
          </div>
        </details>
      ) : task.status === "waiting_input" ? (
        <div className="mt-1.5 flex items-center justify-between gap-2 rounded-lg bg-amber-bg px-2.5 py-1.5 text-[11.5px] text-amber">
          <span>在任务对话中回复后继续</span>
          {onReplyToTask && <button type="button" onClick={onReplyToTask} className={buttonClass}>前往任务对话</button>}
        </div>
      ) : nodes.some(node => node.status === "waiting_approval") ? (
        <div className="mt-1.5 text-[11.5px] text-amber">节点在等待审批，尚未收到待处理审批项。</div>
      ) : firstBlockingNode ? (
        <div className="mt-1.5 flex items-center gap-2 rounded-lg bg-red-bg px-2.5 py-1 text-[11.5px] text-red">
          <CircleX className="shrink-0" size={13} aria-hidden />
          <span className="min-w-0 flex-1 truncate" title={nodeActivity(firstBlockingNode, overview.nodeMap)}>
            {firstBlockingNode.title} · {nodeActivity(firstBlockingNode, overview.nodeMap)}
          </span>
          <button type="button" className={buttonClass} onClick={() => onFocusNode(firstBlockingNode.nodeId)}>查看阻塞</button>
        </div>
      ) : compactMap ? null : workerFailure ? (
        <div className="mt-1.5 flex items-center gap-2 rounded-lg bg-red-bg px-2.5 py-1 text-[11.5px] text-red">
          <span className="min-w-0 flex-1 truncate">{workerFailure.title} · {workerFailure.status === "failed" ? "执行失败" : "已取消"}</span>
          <button type="button" onClick={onViewHandoffs} className={buttonClass}>查看认领</button>
        </div>
      ) : activeHandoff ? (
        <div className="mt-1.5 flex items-center gap-2 rounded-lg bg-subtle px-2.5 py-1 text-[11.5px] text-fg-muted">
          <span className="min-w-0 flex-1 truncate">{activeHandoff.title} · {handoffState}</span>
          <button type="button" onClick={onViewHandoffs} className={buttonClass}>查看认领</button>
        </div>
      ) : running ? (
        <div className="mt-1.5 flex items-center gap-2 text-[11.5px] text-fg-muted">
          <span className="min-w-0 flex-1 truncate">{running.title} · {nodeActivity(running, overview.nodeMap)}</span>
          <button type="button" className={buttonClass} onClick={() => onFocusNode(running.nodeId)}>查看节点</button>
        </div>

      ) : null}
    </section>
  );
}

function TaskCardWall({
  stages,
  nodeMap,
  selectedNodeId,
  onSelectNode,
  compact,
  showRoundLabel
}: {
  stages: VisualStage[];
  nodeMap: Record<string, VisualNodeItem>;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
  compact: boolean;
  showRoundLabel: boolean;
}) {
  const rounds = useMemo(() => {
    const grouped = new Map<number, VisualStage[]>();
    for (const stage of stages) {
      const list = grouped.get(stage.round) ?? [];
      list.push(stage);
      grouped.set(stage.round, list);
    }
    return [...grouped.entries()];
  }, [stages]);

  if (stages.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-fg-faint">
        当前筛选条件下暂无匹配任务
      </div>
    );
  }

  return (
    <div className={`flex flex-col ${compact ? "gap-4 p-3" : "gap-6 p-5"}`}>
      {rounds.map(([round, roundStages]) => (
        <section key={round} className="flex flex-col gap-3">
          {showRoundLabel && (
            <div className="flex items-center gap-2 px-1 text-[11.5px] font-medium text-fg-muted">
              <span>第 {round} 轮</span>
              <span className="h-px flex-1 bg-line/60" />
            </div>
          )}
          {roundStages.map((stage) => (
            <div key={`${round}_${stage.indexInRound}`} className="flex flex-col gap-2">
              <div className="flex items-center gap-2 px-1 text-[11px] font-medium text-fg-faint">
                <span>阶段 {stage.indexInRound + 1}</span>
                {stage.nodes.length > 1 && <span>· {stage.nodes.length} 并行</span>}
                <span className="h-px flex-1 bg-line/50" />
              </div>
              <div className={`grid gap-3 ${compact ? "grid-cols-1" : "grid-cols-1 md:grid-cols-2 xl:grid-cols-3"}`}>
                {stage.nodes.map((item) => (
                  <TaskNodeCard
                    key={item.nodeId}
                    item={item}
                    activity={nodeActivity(item, nodeMap)}
                    selected={selectedNodeId === item.nodeId}
                    onSelect={() => onSelectNode(item.nodeId)}
                  />
                ))}
              </div>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

/** 单个可点击任务节点卡片：展示认领 Agent、任务标题、实时进度条与当前阶段活动 */
function TaskNodeCard({
  item,
  activity,
  selected,
  onSelect,
  buttonRef
}: {
  item: VisualNodeItem;
  activity: string;
  selected: boolean;
  onSelect: () => void;
  buttonRef?: (el: HTMLButtonElement | null) => void;
}) {
  const isRunning = item.status === "running";
  const isWaiting = item.status === "waiting_approval";

  return (
    <button
      ref={buttonRef}
      type="button"
      data-execution-node={item.nodeId}
      aria-pressed={selected}
      onClick={onSelect}
      className={`group flex w-full flex-col rounded-xl p-3.5 text-left transition-colors ${
        selected
          ? "bg-active"
          : isWaiting
            ? "bg-amber-bg/70 hover:bg-amber-bg"
            : isRunning
              ? "bg-blue/5 hover:bg-blue/10"
              : "bg-surface hover:bg-hover"
      }`}
    >
      {/* 顶部：认领 Agent 徽章 + 状态标签 */}
      <div className="flex items-center gap-1.5">
        <span
          className={`inline-flex max-w-[65%] items-center gap-1.5 truncate rounded-full px-2 py-0.5 text-[10.5px] font-medium ${item.agentAccent.badgeClass}`}
          title={item.agentName}
        >
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${item.agentAccent.dotClass} ${isRunning ? "animate-pulse" : ""}`} />
          <span className="truncate">{item.agentName}</span>
        </span>
        <span className={`ml-auto inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${STATUS_CHIP[item.status]}`}>
          {isRunning && <Loader2 size={9} className="motion-safe:animate-spin" />}
          {item.status === "completed" && <CheckCircle2 size={9} />}
          {item.status === "failed" && <CircleX size={9} />}
          {isWaiting && <ShieldAlert size={9} />}
          {item.status === "pending" && <Circle size={9} />}
          <span>{STATUS_LABEL[item.status]}</span>
        </span>
      </div>

      {/* 任务标题 */}
      <div className="mt-2 flex items-start gap-1.5">
        <span className="min-w-0 flex-1 text-[12.5px] leading-[1.45] font-semibold text-fg line-clamp-2">
          {item.title}
        </span>
        {item.isVerificationStep && (
          <span className="mt-0.5 shrink-0 text-fg-faint" title="验证步骤">
            <ShieldCheck size={13} />
          </span>
        )}
      </div>

      <div className="mt-1.5 min-h-[18px] truncate text-[11px] text-fg-muted" title={activity}>
        {activity}
      </div>

      <div className="mt-2 flex items-center justify-between text-[10.5px] text-fg-faint">
        <span>{item.phaseCount > 0 ? `${item.phaseCount} 步操作` : item.nodeId}</span>
        <span className="inline-flex items-center gap-0.5 text-fg-muted opacity-70 transition-opacity group-hover:opacity-100">
          <span>详情</span>
          <ChevronRight size={11} />
        </span>
      </div>
    </button>
  );
}
