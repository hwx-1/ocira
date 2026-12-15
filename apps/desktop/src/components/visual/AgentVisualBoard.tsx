import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentClaimMap } from "./AgentClaimMap";
import { EphemeralSwarmCard } from "../EphemeralSwarmCard";
import {
  ArrowLeft,
  Bot,
  CheckCircle2,
  ChevronRight,
  Circle,
  CircleX,
  Hand,
  LayoutGrid,
  LayoutList,
  Loader2,
  Monitor,
  Network,
  Search,
  Minus,
  Plus,
  Maximize,
  Crosshair,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users
} from "lucide-react";
import type { DagNodeStatus, ExpertConfig } from "@myagent/protocol-sdk";
import type { ApprovalItem, TaskDetail, TaskSummary } from "../../lib/workspace-types";
import {
  buildDagCoordinationActions,
  buildSwarmActions,
  buildTaskVisualOverview,
  type AgentLane,
  type SwarmActionItem,
  type VisualEdge,
  type VisualNodeItem,
  type VisualStage
} from "./agent-visual-model";
import { TaskNodeDetailDrawer } from "./TaskNodeDetailDrawer";
import { clampGraphZoom, matchesExecutionNode, type ExecutionFilter } from "./execution-controls";

type BoardViewMode = "graph" | "agents" | "cards";


const STATUS_LABEL: Record<DagNodeStatus, string> = {
  pending: "等待前置",
  running: "执行中",
  waiting_approval: "待审批",
  completed: "已完成",
  failed: "失败"
};

const STATUS_CHIP: Record<DagNodeStatus, string> = {
  pending: "bg-active text-fg-muted",
  running: "bg-blue/10 text-blue",
  waiting_approval: "bg-amber-bg text-amber",
  completed: "bg-green-bg text-green",
  failed: "bg-red-bg text-red"
};

interface MeasuredEdge {
  edge: VisualEdge;
  d: string;
  endX: number;
  endY: number;
}

export interface AgentVisualBoardProps {
  task: TaskSummary | null;
  detail: TaskDetail | undefined;
  experts: ExpertConfig[];
  pendingApprovals: ApprovalItem[];
  approvalBusy?: Record<string, "approve" | "reject">;
  onResolve?: (approvalId: string, approved: boolean, feedback?: string) => void;
  onOpenChanges?: () => void;
  onOpenComputerWindow?: () => void;
  /** 返回主对话视图 */
  onBackToChat?: () => void;
  /** 从对话流点击某节点跳转过来时，自动选中并展开该任务详情 */
  focusNodeRequest?: { nodeId: string; nonce: number } | null;
  /** 在右侧窄 Dock 面板中展示时开启紧凑布局 */
  compact?: boolean;
  floating?: boolean;
}

/** 多 Agent 编程可视化视图：支持「协作流程图（DAG）」「Agent 认领看板」「卡片」三种视图，点击任意任务查看实时详情 */
export function AgentVisualBoard({
  task,
  detail,
  experts,
  pendingApprovals,
  approvalBusy,
  onResolve,
  onOpenChanges,
  onOpenComputerWindow,
  onBackToChat,
  focusNodeRequest,
  compact = false,
  floating = false
}: AgentVisualBoardProps) {
  const [viewMode, setViewMode] = useState<BoardViewMode>("graph");
  const [statusFilter, setStatusFilter] = useState<ExecutionFilter>("all");
  const [query, setQuery] = useState("");
  const [roundFilter, setRoundFilter] = useState<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const searchRef = useRef<HTMLInputElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasWidthRef = useRef(0);
  const saveCanvasWidth = useCallback((width: number) => { canvasWidthRef.current = width; }, []);

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const appliedFocusNonceRef = useRef<number>(0);

  const overview = useMemo(
    () => buildTaskVisualOverview(detail, experts, task?.status),
    [detail, experts, task?.status]
  );
  const roundOptions = [...overview.rounds].sort((a, b) => b - a);
  const priorityNodes = overview.nodes.filter((item) => item.status === "waiting_approval" || item.status === "failed");
  const coordinationActions = useMemo(
    () => [
      ...buildDagCoordinationActions(overview),
      ...buildSwarmActions(detail?.swarm, overview.nodeMap)
    ],
    [overview, detail?.swarm]
  );
  const latestAction = useMemo(() => {
    let latest: SwarmActionItem | null = null;
    for (const action of coordinationActions) {
      if (!action.kind.startsWith("task_")) continue;
      if (!latest || (action.timestamp || 0) >= (latest.timestamp || 0)) latest = action;
    }
    return latest;
  }, [coordinationActions]);

  // 切换任务时重置选中的节点与已消费的聚焦序号
  useEffect(() => {
    setSelectedNodeId(null);
    setQuery("");
    setRoundFilter(null);
    setStatusFilter("all");
    setZoom(1);
    appliedFocusNonceRef.current = 0;
  }, [task?.id]);

  // 外部请求聚焦到指定任务节点：每个 nonce 仅消费一次，防止后续数据刷新覆盖用户手动点选的阶段（如点击阶段 2 弹回阶段 1）
  useEffect(() => {
    if (!focusNodeRequest?.nodeId) return;
    if (appliedFocusNonceRef.current === focusNodeRequest.nonce) return;
    if (overview.nodeMap[focusNodeRequest.nodeId]) {
      appliedFocusNonceRef.current = focusNodeRequest.nonce;
      setQuery("");
      setRoundFilter(null);
      setStatusFilter("all");
      setSelectedNodeId(focusNodeRequest.nodeId);
    }
  }, [focusNodeRequest, overview.nodeMap]);

  const selectedItem = selectedNodeId ? overview.nodeMap[selectedNodeId] ?? null : null;
  const selectedExpert = useMemo(
    () => (selectedItem ? experts.find((e) => e.id === selectedItem.expertId) : undefined),
    [experts, selectedItem]
  );

  const matchesFilter = useCallback(
    (item: VisualNodeItem) => matchesExecutionNode(item, statusFilter, roundFilter, query),
    [statusFilter, roundFilter, query]
  );
  const visibleNodes = overview.nodes.filter(matchesFilter);
  const visibleCount = visibleNodes.length;
  const resetFilters = () => { setQuery(""); setRoundFilter(null); setStatusFilter("all"); };
  const fitGraph = () => {
    if (canvasWidthRef.current && viewportRef.current) {
      setZoom(clampGraphZoom(Math.min(1, (viewportRef.current.clientWidth - 24) / canvasWidthRef.current)));
      viewportRef.current.scrollTo({ left: 0, top: 0 });
    }
  };
  const focusNode = (id: string) => {
    const viewport = viewportRef.current;
    const node = viewport && Array.from(viewport.querySelectorAll<HTMLElement>("[data-execution-node]")).find(el => el.dataset.executionNode === id);
    if (node) node.scrollIntoView({ block: "nearest", inline: "center" });
    else resetFilters();
    setSelectedNodeId(id);
  };

  const filteredStages = useMemo(
    () =>
      overview.stages
        .map((stage) => ({ ...stage, nodes: stage.nodes.filter((n) => matchesFilter(n)) }))
        .filter((stage) => stage.nodes.length > 0),
    [overview.stages, matchesFilter]
  );
  // 存在多个对话轮次时，在阶段标题上标出所属轮次（最新轮次排在最前）
  const showRoundLabel = overview.rounds.length > 1;

  const filteredAgents = useMemo(
    () =>
      overview.agents
        .map((agent) => ({
          ...agent,
          tasks: agent.tasks.filter((t) => matchesFilter(t))
        }))
        .filter((agent) => agent.tasks.length > 0),
    [overview.agents, matchesFilter]
  );

  if (!task) {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-2.5 bg-surface px-6 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-subtle text-fg-faint">
          <Network size={20} />
        </div>
        <div className="text-[14px] font-semibold text-fg">多 Agent 编程视图</div>
        <p className="m-0 max-w-[320px] text-[12px] leading-[1.65] text-fg-faint">
          选择一个任务对话后，可在此实时查看每个 Agent 认领了哪些子任务、上下游协作进度与任务执行详情。
        </p>
      </div>
    );
  }

  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-1 overflow-hidden bg-surface">
      {/* 左侧主画布区 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
          event.preventDefault(); event.stopPropagation(); searchRef.current?.focus();
        } else if (event.key === "Escape" && event.target === searchRef.current) {
          event.preventDefault(); event.stopPropagation(); setQuery(""); searchRef.current?.blur();
        }
      }}>
        {/* 顶部总览进度与视图切换栏 */}
        <div className="shrink-0 border-b border-line/60 bg-[linear-gradient(120deg,var(--surface),color-mix(in_srgb,var(--blue)_8%,var(--surface)))] px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            {onBackToChat && (
              <button
                type="button"
                onClick={onBackToChat}
                className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface px-2.5 py-1 text-[12px] font-medium text-fg shadow-2xs transition-colors hover:bg-hover"
              >
                <ArrowLeft size={13} />
                <span>返回对话</span>
              </button>
            )}
            {/* 视图切换：协作流程图 / Agent 认领 */}
            <div className="inline-flex gap-0.5 rounded-lg bg-subtle p-0.5 text-[11.5px]">
              <button
                type="button"
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition-colors ${
                  viewMode === "graph" ? "bg-surface font-medium text-fg" : "text-fg-muted hover:text-fg"
                }`}
                aria-pressed={viewMode === "graph"}
                onClick={() => setViewMode("graph")}
              >
                <Network size={12} />
                <span>协作流程图</span>
              </button>
              <button
                type="button"
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition-colors ${
                  viewMode === "agents" ? "bg-surface font-medium text-fg" : "text-fg-muted hover:text-fg"
                }`}
                aria-pressed={viewMode === "agents"}
                onClick={() => setViewMode("agents")}
              >
                <LayoutGrid size={12} />
                <span>{floating ? "Agent 认领图" : "Agent 认领"}</span>
                {coordinationActions.length > 0 && (
                  <span
                    className="rounded-full bg-blue/15 px-1 text-[9.5px] tabular-nums text-blue"
                    title={`${coordinationActions.length} 条调度动作`}
                  >
                    {coordinationActions.length}
                  </span>
                )}
              </button>
              {!floating && <button
                type="button"
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition-colors ${
                  viewMode === "cards" ? "bg-surface font-medium text-fg" : "text-fg-muted hover:text-fg"
                }`}
                aria-pressed={viewMode === "cards"}
                onClick={() => setViewMode("cards")}
                title="卡片模式：按轮次与阶段纵向排列任务卡片"
              >
                <LayoutList size={12} />
                <span>卡片</span>
              </button>}
            </div>

            {/* 关键计数指标 */}
            {overview.totalTasks > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-fg-muted">
                <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-0.5">
                  <Users size={11} className="text-fg-faint" />
                  <span>{overview.agents.length} 个 Agent</span>
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-0.5 tabular-nums">
                  <span>
                    {overview.completedTasks}/{overview.totalTasks} 任务完成
                  </span>
                </span>
                {overview.runningTasks > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-blue/10 px-2 py-0.5 text-blue">
                    <Loader2 size={10} className="animate-spin" />
                    <span>{overview.runningTasks} 执行中</span>
                  </span>
                )}
                {overview.waitingApprovalTasks > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-bg px-2 py-0.5 text-amber">
                    <ShieldAlert size={10} />
                    <span>{overview.waitingApprovalTasks} 待审批</span>
                  </span>
                )}
                {overview.failedTasks > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-red-bg px-2 py-0.5 text-red">
                    <CircleX size={10} />
                    <span>{overview.failedTasks} 失败</span>
                  </span>
                )}
              </div>
            )}

            <div className="flex-1" />

            {/* 当前任务存在电脑操控记录或待审批时，提供一键唤起实时小窗入口 */}
            {onOpenComputerWindow &&
              ((detail?.computerActions?.length ?? 0) > 0 ||
                pendingApprovals.some((a) => a.actionType.startsWith("computer."))) && (
                <button
                  type="button"
                  onClick={onOpenComputerWindow}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-blue/10 px-2.5 py-0.5 text-[11px] font-medium text-blue hover:bg-blue/15"
                  title="打开电脑操控实时小窗"
                >
                  <Monitor size={11} />
                  <span>操控小窗</span>
                </button>
              )}

            {/* 状态过滤（节点较多时便于快速聚焦） */}
            {overview.totalTasks > 0 && (
              <div className="inline-flex items-center gap-1 text-[11px]">
                {(
                  [
                    { id: "all", label: "全部" },
                    { id: "active", label: "进行中" },
                    { id: "approval", label: "待审批" },
                    { id: "completed", label: "已完成" },
                    { id: "failed", label: "失败" }
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className={`rounded-full px-2 py-0.5 transition-colors ${
                      statusFilter === f.id
                        ? "bg-active font-medium text-fg"
                        : "text-fg-faint hover:bg-hover hover:text-fg"
                    }`}
                    aria-pressed={statusFilter === f.id}
                    onClick={() => setStatusFilter(f.id)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <label className="flex min-w-[136px] flex-1 items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-1.5 focus-within:border-blue">
              <Search size={13} className="text-fg-faint" />
              <input ref={searchRef} aria-label="搜索执行节点" value={query} onChange={(e) => setQuery(e.target.value)}
                className="min-w-0 flex-1 bg-transparent text-xs text-fg outline-none" placeholder="搜索任务、Agent 或阶段"
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing && visibleNodes[0]) {
                    event.preventDefault();
                    focusNode(visibleNodes[0].nodeId);
                  }
                }} />
            </label>
            {roundOptions.length > 1 && (
              <select aria-label="筛选执行轮次" value={roundFilter ?? ""} className="rounded-lg border border-line bg-surface px-2 py-1.5 text-xs text-fg"
                onChange={(e) => setRoundFilter(e.target.value ? Number(e.target.value) : null)}>
                <option value="">全部轮次</option>
                {roundOptions.map((round) => <option key={round} value={round}>第 {round} 轮</option>)}
              </select>
            )}
            <span className="tabular-nums text-[11px] text-fg-muted" aria-live="polite">{visibleCount}/{overview.totalTasks} 个节点</span>
            {(query || roundFilter !== null || statusFilter !== "all") &&
              <button type="button" className="rounded px-2 py-1 text-xs text-blue hover:bg-hover" onClick={resetFilters}>清除筛选</button>}
            {viewMode === "graph" && overview.totalTasks > 0 && (
              <div className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface px-1 py-0.5">
                <button type="button" aria-label="缩小图谱" disabled={zoom <= .4} className="rounded p-1 hover:bg-hover disabled:opacity-40" onClick={() => setZoom(clampGraphZoom(zoom - .1))}><Minus size={13} /></button>
                <button type="button" title="重置缩放" className="min-w-[42px] text-[11px] tabular-nums" onClick={() => setZoom(1)}>{Math.round(zoom*100)}%</button>
                <button type="button" aria-label="放大图谱" disabled={zoom >= 1.6} className="rounded p-1 hover:bg-hover disabled:opacity-40" onClick={() => setZoom(clampGraphZoom(zoom + .1))}><Plus size={13} /></button>
                <button type="button" aria-label="适应画布" title="适应画布" className="rounded p-1 hover:bg-hover" onClick={fitGraph}><Maximize size={13} /></button>
                {selectedNodeId && visibleNodes.some((node) => node.nodeId === selectedNodeId) && <button type="button" aria-label="定位选中节点" className="rounded p-1 hover:bg-hover" onClick={() => focusNode(selectedNodeId)}><Crosshair size={13} /></button>}
              </div>
            )}
          </div>

          {/* 总体进度条与目标摘要 */}
          <div className="mt-2 flex items-center gap-3" role="progressbar" aria-label="整体执行进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={overview.overallProgressPct}>
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-active">
              <div
                className={`h-full rounded-full transition-[width] duration-300 ${
                  overview.failedTasks > 0
                    ? "bg-red"
                    : overview.completedTasks === overview.totalTasks && overview.totalTasks > 0
                      ? "bg-green"
                      : "bg-blue"
                }`}
                style={{ width: `${Math.max(overview.overallProgressPct, overview.isPlanning ? 12 : 0)}%` }}
              />
            </div>
            <span className="shrink-0 text-[11px] font-medium tabular-nums text-fg-muted">
              {overview.overallProgressPct}%
            </span>
          </div>
          {overview.goalSummary && (
            <p className="m-0 mt-1.5 line-clamp-2 text-[11.5px] leading-[1.55] text-fg-muted" title={overview.goalSummary}>
              {overview.goalSummary}
            </p>
          )}
          {latestAction && (
            <button
              type="button"
              onClick={() => setViewMode("agents")}
              className="mt-1.5 flex w-full items-center gap-1.5 rounded-lg bg-subtle/60 px-2 py-1 text-left text-[11px] text-fg-muted transition-colors hover:bg-hover"
              title="查看全部 Agent 调度动作"
            >
              <span className="shrink-0">
                <SwarmActionIcon action={latestAction} />
              </span>
              <span className="shrink-0 font-medium text-fg">调度动态</span>
              <span className="min-w-0 flex-1 truncate">
                {latestAction.actorKind === "node"
                  ? `节点「${latestAction.actorName}」`
                  : latestAction.actorName || "主控"}{" "}
                · {swarmActionLabel(latestAction)}
                {latestAction.taskTitle ? `「${latestAction.taskTitle}」` : ""}
              </span>
              <span className="shrink-0 text-fg-faint">全部 {coordinationActions.length}</span>
            </button>
          )}
        </div>

        {priorityNodes.length > 0 && (
          <section aria-label="需要关注的节点" className="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-line bg-subtle px-4 py-2">
            <span className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-fg"><ShieldAlert size={13} />需要关注</span>
            {priorityNodes.slice(0, 5).map((node) => (
              <button type="button" key={node.nodeId} title={node.title} onClick={() => focusNode(node.nodeId)}
                className={`max-w-[190px] shrink-0 truncate rounded-lg border border-line bg-surface px-2 py-1 text-[11px] hover:bg-hover ${node.status === "failed" ? "text-red" : "text-amber"}`}>
                {STATUS_LABEL[node.status]} · {node.title}
              </button>
            ))}
            {priorityNodes.length > 5 && <span className="shrink-0 text-[11px] text-fg-muted">另有 {priorityNodes.length - 5} 项</span>}
          </section>
        )}

        {/* 主画布内容 */}
        <div ref={viewportRef} className="min-h-0 flex-1 overflow-auto bg-[radial-gradient(var(--line)_1px,transparent_1px)] bg-[length:18px_18px]">
          {floating && viewMode === "agents" && detail?.swarm && detail.swarm.tasks.length > 0 && (
            <AgentClaimMap swarm={detail.swarm} detail={detail} />
          )}
          {!floating && detail?.swarm && detail.swarm.tasks.length > 0 && (
            <div className="px-3 pt-3">
              <EphemeralSwarmCard key={task.id} swarm={detail.swarm} detail={detail} defaultOpen />
            </div>
          )}
          {!detail?.loaded ? (
            <div role="status" className="flex min-h-28 items-center justify-center gap-2 text-xs text-fg-muted">
              <Loader2 size={14} className="motion-safe:animate-spin" /> 正在同步执行事件…
            </div>
          ) : overview.isPlanning && coordinationActions.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-subtle text-blue">
                <Loader2 size={20} className="animate-spin" />
              </div>
              <div className="text-[13.5px] font-semibold text-fg">正在拆解任务并分配给各 Agent…</div>
              <p className="m-0 max-w-[340px] text-[12px] leading-[1.65] text-fg-faint">
                主控模型正在生成 DAG 协作计划，计划就绪后这里会实时展示每个 Agent 认领的任务与依赖关系。
              </p>
            </div>
          ) : overview.totalTasks === 0 && coordinationActions.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2.5 px-6 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-subtle text-fg-faint">
                <Sparkles size={18} />
              </div>
              <div className="text-[13.5px] font-medium text-fg">当前对话暂无多步骤编排节点</div>
              <p className="m-0 max-w-[320px] text-[12px] leading-[1.65] text-fg-faint">
                当任务拆解为多个子步骤或由多个专家 Agent 协同执行时，认领关系与实时进度会自动呈现在这里。
              </p>
            </div>
          ) : viewMode === "graph" && overview.totalTasks > 0 ? (
            <DagGraphCanvas
              stages={filteredStages}
              edges={overview.edges}
              zoom={zoom}
              onCanvasWidth={saveCanvasWidth}
              selectedNodeId={selectedNodeId}
              onSelectNode={(id) => setSelectedNodeId(id)}
              compact={compact}
              showRoundLabel={showRoundLabel}
            />
          ) : viewMode === "cards" && overview.totalTasks > 0 ? (
            <TaskCardWall
              stages={filteredStages}
              selectedNodeId={selectedNodeId}
              onSelectNode={(id) => setSelectedNodeId(id)}
              compact={compact}
              showRoundLabel={showRoundLabel}
            />
          ) : (
            <AgentLanesBoard
              agents={filteredAgents}
              actions={coordinationActions}
              selectedNodeId={selectedNodeId}
              onSelectNode={(id) => setSelectedNodeId(id)}
              compact={compact}
              showRoundLabel={showRoundLabel}
            />
          )}
        </div>
      </div>

      {/* 点击任务节点后打开的详情抽屉 */}
      {selectedItem && (
        <TaskNodeDetailDrawer
          item={selectedItem}
          nodeMap={overview.nodeMap}
          expert={selectedExpert}
          pendingApprovals={pendingApprovals}
          approvalBusy={approvalBusy}
          onResolve={onResolve}
          onSelectNode={(id) => setSelectedNodeId(id)}
          onOpenChanges={onOpenChanges}
          onClose={() => setSelectedNodeId(null)}
          compact={compact}
          projectPath={task?.workspacePath}
        />
      )}
    </div>
  );
}

/** 协作流程图画布：按「轮次 + 拓扑阶段」排布节点（最新轮次在最前），用动态测量的 SVG 贝塞尔曲线连接依赖关系 */
function DagGraphCanvas({
  stages,
  edges,
  zoom,
  onCanvasWidth,
  selectedNodeId,
  onSelectNode,
  compact,
  showRoundLabel
}: {
  stages: VisualStage[];
  edges: VisualEdge[];
  zoom: number;
  onCanvasWidth: (width: number) => void;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
  compact: boolean;
  showRoundLabel: boolean;
}) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [measuredEdges, setMeasuredEdges] = useState<MeasuredEdge[]>([]);
  const [svgSize, setSvgSize] = useState({ width: 0, height: 0 });

  const visibleIds = useMemo(() => {
    const set = new Set<string>();
    for (const st of stages) {
      for (const item of st.nodes) set.add(item.nodeId);
    }
    return set;
  }, [stages]);

  const activeEdges = useMemo(
    () => edges.filter((e) => visibleIds.has(e.from) && visibleIds.has(e.to)),
    [edges, visibleIds]
  );

  const measure = useCallback(() => {
    const container = canvasRef.current;
    if (!container) return;
    const baseRect = container.getBoundingClientRect();
    const nextEdges: MeasuredEdge[] = [];

    for (const edge of activeEdges) {
      const fromEl = nodeRefs.current[edge.from];
      const toEl = nodeRefs.current[edge.to];
      if (!fromEl || !toEl) continue;

      const fr = fromEl.getBoundingClientRect();
      const tr = toEl.getBoundingClientRect();
      const x1 = (fr.right - baseRect.left) / zoom;
      const y1 = (fr.top + fr.height / 2 - baseRect.top) / zoom;
      const x2 = (tr.left - baseRect.left) / zoom;
      const y2 = (tr.top + tr.height / 2 - baseRect.top) / zoom;
      const dx = Math.max(28, Math.abs(x2 - x1) * 0.45);
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      nextEdges.push({ edge, d, endX: x2, endY: y2 });
    }

    onCanvasWidth(container.scrollWidth);
    setSvgSize({ width: container.scrollWidth, height: container.scrollHeight });
    setMeasuredEdges(nextEdges);
  }, [activeEdges, zoom, onCanvasWidth]);

  useLayoutEffect(() => {
    measure();
    const container = canvasRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(container);
    return () => ro.disconnect();
  }, [measure, stages]);

  if (stages.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-fg-faint">
        当前筛选条件下暂无匹配任务
      </div>
    );
  }

  return (
    <div
      className="relative min-h-full w-max p-5"
      style={{ zoom }}
      ref={canvasRef}
    >
      {/* 动态依赖连线层 */}
      {measuredEdges.length > 0 && (
        <svg
          className="pointer-events-none absolute top-0 left-0 z-0 overflow-visible"
          width={svgSize.width}
          height={svgSize.height}
          aria-hidden="true"
        >
          {measuredEdges.map(({ edge, d, endX, endY }) => {
            const stroke =
              edge.state === "completed"
                ? "var(--green)"
                : edge.state === "active"
                  ? "var(--blue)"
                  : edge.state === "failed"
                    ? "var(--red)"
                    : "var(--border-strong)";
            const connected = !selectedNodeId || edge.from === selectedNodeId || edge.to === selectedNodeId;
            return (
              <g key={edge.id} opacity={connected ? 1 : 0.2}>
                <path
                  d={d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={edge.state === "active" || edge.state === "completed" ? 2 : 1.5}
                  strokeDasharray={edge.state === "active" ? "5 4" : undefined}
                  opacity={edge.state === "pending" ? 0.8 : 0.92}
                />
                <circle cx={endX} cy={endY} r={3} fill={stroke} />
              </g>
            );
          })}
        </svg>
      )}

      {/* 阶段列：最新轮次在最前（最左），同一轮内按拓扑顺序递增 */}
      <div className={`relative z-10 flex items-start ${compact ? "gap-8" : "gap-12"}`}>
        {stages.map(({ round, indexInRound, nodes: stageNodes }) => (
          <div
            key={`${round}_${indexInRound}`}
            className={`flex shrink-0 flex-col gap-3 ${compact ? "w-[236px]" : "w-[272px]"}`}
          >
            <div className="flex items-center justify-between px-1">
              <span className="text-[11px] font-medium text-fg-faint">
                {showRoundLabel ? `第 ${round} 轮 · 阶段 ${indexInRound + 1}` : `阶段 ${indexInRound + 1}`}
                {stageNodes.length > 1 ? ` · ${stageNodes.length} 并行` : ""}
              </span>
            </div>

            <div className="flex flex-col gap-3">
              {stageNodes.map((item) => (
                <TaskNodeCard
                  key={item.nodeId}
                  item={item}
                  selected={selectedNodeId === item.nodeId}
                  onSelect={() => onSelectNode(item.nodeId)}
                  buttonRef={(el) => {
                    nodeRefs.current[item.nodeId] = el;
                  }}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** 卡片模式：不画连线，按「轮次 → 阶段」纵向铺开任务卡片墙，便于窄栏与多轮快速浏览 */
function TaskCardWall({
  stages,
  selectedNodeId,
  onSelectNode,
  compact,
  showRoundLabel
}: {
  stages: VisualStage[];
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
  selected,
  onSelect,
  buttonRef
}: {
  item: VisualNodeItem;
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
              : "bg-subtle/75 hover:bg-hover/80"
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
          {isRunning && <Loader2 size={9} className="animate-spin" />}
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

      {/* 实时阶段活动 / 认领说明预览 */}
      <div className="mt-1.5 min-h-[18px] truncate text-[11px] text-fg-muted">
        {item.latestPhase
          ? item.latestPhase
          : item.node.instruction
            ? item.node.instruction
            : item.status === "pending"
              ? "等待前置任务完成"
              : item.status === "completed"
                ? "已完成交付，点击查看详情"
                : "正在执行…"}
      </div>

      {/* 进度条 + 元数据 */}
      <div className="mt-2.5 flex items-center gap-2">
        <div className="h-1 flex-1 overflow-hidden rounded-full bg-active">
          <div
            className={`h-full rounded-full transition-[width] duration-300 ${
              item.status === "failed"
                ? "bg-red"
                : item.status === "completed"
                  ? "bg-green"
                  : isWaiting
                    ? "bg-amber"
                    : "bg-blue"
            }`}
            style={{ width: `${item.progressPct}%` }}
          />
        </div>
        <span className="shrink-0 text-[10px] tabular-nums text-fg-faint">{item.progressPct}%</span>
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

/** 单条调度动作的图标 */
function SwarmActionIcon({ action }: { action: SwarmActionItem }) {
  if (action.kind === "task_finished" && (action.status === "failed" || action.status === "cancelled")) {
    return <CircleX size={13} className="text-red" />;
  }
  switch (action.kind) {
    case "agent_created":
      return <Bot size={13} className="text-blue" />;
    case "agent_destroyed":
      return <Trash2 size={13} className="text-fg-faint" />;
    case "task_published":
      return <Send size={13} className="text-blue" />;
    case "task_claimed":
      return <Hand size={13} className="text-amber" />;
    case "task_started":
      return <Loader2 size={13} className="text-blue" />;
    case "task_progress":
      return <Send size={13} className="text-blue" />;
    case "task_finished":
      return <CheckCircle2 size={13} className="text-green" />;
  }
}

function swarmActionLabel(action: SwarmActionItem): string {
  switch (action.kind) {
    case "agent_created":
      return action.role === "lead" ? "创建子主控 Agent" : "创建临时 Agent";
    case "agent_destroyed":
      return "销毁临时 Agent";
    case "task_published":
      return "发送任务";
    case "task_claimed":
      return "认领任务";
    case "task_started":
      return "开始执行";
    case "task_progress":
      return "汇报进度";
    case "task_finished":
      return action.status === "failed" ? "任务失败" : action.status === "cancelled" ? "任务取消" : "完成任务";
  }
}

function formatSwarmActionTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** 调度动作时间线：把「发送任务 / 认领任务」等临时 Agent 协调动作按轮次呈现 */
function SwarmActionFeed({
  actions,
  compact,
  showRoundLabel
}: {
  actions: SwarmActionItem[];
  compact: boolean;
  showRoundLabel: boolean;
}) {
  const grouped = useMemo(() => {
    const map = new Map<number, SwarmActionItem[]>();
    for (const action of actions) {
      const list = map.get(action.round) ?? [];
      list.push(action);
      map.set(action.round, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => {
        const at = a.timestamp > 0 ? a.timestamp : Number.MAX_SAFE_INTEGER;
        const bt = b.timestamp > 0 ? b.timestamp : Number.MAX_SAFE_INTEGER;
        return at - bt;
      });
    }
    return [...map.entries()].sort((a, b) => b[0] - a[0]);
  }, [actions]);

  if (actions.length === 0) return null;

  return (
    <section className={`rounded-xl bg-subtle/55 ${compact ? "p-2.5" : "p-3"}`}>
      <div className="mb-2 flex items-center gap-2">
        <span className="text-[11.5px] font-semibold text-fg">Agent 调度动作</span>
        <span className="rounded-full bg-surface px-1.5 text-[10px] tabular-nums text-fg-faint">{actions.length}</span>
        <span className="ml-auto truncate text-[10.5px] text-fg-faint">派发 / 认领 / 执行 / 汇报 / 完成</span>
      </div>
      <div className="flex flex-col gap-3">
        {grouped.map(([round, roundActions]) => (
          <div key={round}>
            {showRoundLabel && (
              <div className="mb-1 px-1 text-[10.5px] font-medium text-fg-faint">第 {round} 轮</div>
            )}
            <ol className="flex flex-col gap-0.5">
              {roundActions.map((action) => {
                const actorLabel =
                  action.actorKind === "node" ? `节点「${action.actorName}」` : action.actorName || "主控";
                return (
                  <li
                    key={action.id}
                    className="flex items-start gap-2 rounded-lg px-1.5 py-1.5 text-[11.5px] leading-[1.5]"
                  >
                    <span className="mt-0.5 shrink-0">
                      <SwarmActionIcon action={action} />
                    </span>
                    <span className="min-w-0 flex-1 break-words text-fg-muted">
                      <span className="font-medium text-fg">{actorLabel}</span>
                      <span className="mx-1 text-fg-faint">·</span>
                      <span>{swarmActionLabel(action)}</span>
                      {action.taskTitle && <span className="text-fg">「{action.taskTitle}」</span>}
                      {action.summary && <span className="block text-fg-muted">{action.summary}</span>}
                    </span>
                    {action.timestamp > 0 && (
                      <time className="shrink-0 text-[10px] tabular-nums text-fg-faint">
                        {formatSwarmActionTime(action.timestamp)}
                      </time>
                    )}
                  </li>
                );
              })}
            </ol>
          </div>
        ))}
      </div>
    </section>
  );
}

/** 按 Agent 分组的认领看板视图：清晰呈现每个 Agent 认领了哪些任务、调度动作与实时工作进度 */
function AgentLanesBoard({
  agents,
  actions,
  selectedNodeId,
  onSelectNode,
  compact,
  showRoundLabel
}: {
  agents: AgentLane[];
  actions: SwarmActionItem[];
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
  compact: boolean;
  showRoundLabel: boolean;
}) {
  if (agents.length === 0 && actions.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-fg-faint">
        当前筛选条件下暂无匹配的 Agent 任务
      </div>
    );
  }

  return (
    <div className={compact ? "flex flex-col gap-3.5 p-3.5" : "flex flex-col gap-5 p-5"}>
      {actions.length > 0 && (
        <SwarmActionFeed actions={actions} compact={compact} showRoundLabel={showRoundLabel} />
      )}
      {agents.length > 0 && (
        <div className={compact ? "flex flex-col gap-3" : "grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3"}>
          {agents.map((agent) => (
        <section
          key={agent.expertId}
          className="flex flex-col"
        >
          {/* Agent 头部 */}
          <div className="border-b border-line px-1 pb-3">
            <div className="flex items-center gap-2">
              <span
                className={`h-2.5 w-2.5 shrink-0 rounded-full ${agent.accent.dotClass} ${
                  agent.status === "running" ? "animate-pulse" : ""
                }`}
              />
              <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-fg" title={agent.name}>
                {agent.name}
              </span>
              <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${STATUS_CHIP[agent.status]}`}>
                {agent.status === "running" && <Loader2 size={10} className="animate-spin" />}
                <span>{STATUS_LABEL[agent.status]}</span>
              </span>
            </div>

            {/* 实时活动 + 进度 */}
            <div className="mt-1.5 truncate text-[11.5px] text-fg-muted" title={agent.latestActivity}>
              {agent.latestActivity}
            </div>
            <div className="mt-2 flex items-center gap-2">
              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-active">
                <div
                  className={`h-full rounded-full transition-[width] duration-300 ${
                    agent.status === "failed"
                      ? "bg-red"
                      : agent.status === "completed"
                        ? "bg-green"
                        : agent.status === "waiting_approval"
                          ? "bg-amber"
                          : "bg-blue"
                  }`}
                  style={{ width: `${agent.progressPct}%` }}
                />
              </div>
              <span className="shrink-0 text-[10.5px] tabular-nums text-fg-faint">
                {agent.completedCount}/{agent.totalCount} · {agent.progressPct}%
              </span>
            </div>
          </div>

          {/* 该 Agent 认领的任务列表 */}
          <div className="mt-1 flex flex-col gap-0.5">
            {agent.tasks.map((item) => {
              const isSelected = selectedNodeId === item.nodeId;
              return (
                <button
                  key={item.nodeId}
                  type="button"
                  onClick={() => onSelectNode(item.nodeId)}
                  className={`group flex w-full items-start gap-2.5 rounded-lg px-2 py-2.5 text-left transition-colors ${
                    isSelected ? "bg-active" : "hover:bg-hover/70"
                  }`}
                >
                  <span className="mt-0.5 shrink-0">
                    {item.status === "running" ? (
                      <Loader2 size={13} className="animate-spin text-blue" />
                    ) : item.status === "completed" ? (
                      <CheckCircle2 size={13} className="text-green" />
                    ) : item.status === "failed" ? (
                      <CircleX size={13} className="text-red" />
                    ) : item.status === "waiting_approval" ? (
                      <ShieldAlert size={13} className="text-amber" />
                    ) : (
                      <Circle size={13} className="text-fg-faint" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-fg">
                        {item.title}
                      </span>
                      {item.isVerificationStep && (
                        <ShieldCheck size={12} className="shrink-0 text-fg-faint" />
                      )}
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-fg-faint">
                      {item.latestPhase ||
                        (item.dependsOn.length > 0
                          ? `依赖 ${item.dependsOn.length} 个前置任务`
                          : item.status === "completed"
                            ? "已完成 · 点击查看详情"
                            : "点击查看任务详情")}
                    </div>
                  </div>
                  <ChevronRight
                    size={13}
                    className="mt-0.5 shrink-0 text-fg-faint opacity-50 transition-opacity group-hover:opacity-100"
                  />
                </button>
              );
            })}
          </div>
        </section>
          ))}
        </div>
      )}
    </div>
  );
}
