import { reportedPercent } from "../../lib/group-work";
import type { DagNodeStatus, ExpertConfig } from "@myagent/protocol-sdk";
import { currentGroupTaskRound } from "../../lib/group-batch";
import { groupTaskOutcome, isActiveGroupTask, terminalDiscussionKey } from "../../lib/group-recovery";
import {
  isSystemNodeId,
  type BotInfo,
  type EphemeralSwarmActionKind,
  type EphemeralSwarmView,
  type GroupBoardTaskView,
  type GroupInfo,
  type GroupMemberState,
  type GroupMemberStatus,
  type GroupMessageView,
  type NodeState,
  type TaskDetail,
  type TaskSummary,
  type WorkerInfo
} from "../../lib/workspace-types";

export interface AgentAccent {
  id: string;
  /** Tailwind 背景与文字组合（徽章 / 头像） */
  badgeClass: string;
  /** 左侧或顶部标识条颜色 */
  dotClass: string;
  /** 选中或高亮时的柔和描边 */
  ringClass: string;
}

const AGENT_ACCENTS: AgentAccent[] = [
  {
    id: "indigo",
    badgeClass: "bg-blue/10 text-blue",
    dotClass: "bg-blue",
    ringClass: "border-blue/40"
  },
  {
    id: "emerald",
    badgeClass: "bg-green-bg text-green",
    dotClass: "bg-green",
    ringClass: "border-green/40"
  },
  {
    id: "amber",
    badgeClass: "bg-amber-bg text-amber",
    dotClass: "bg-amber",
    ringClass: "border-amber-border"
  },
  {
    id: "rose",
    badgeClass: "bg-red-bg text-red",
    dotClass: "bg-red",
    ringClass: "border-red/35"
  },
  {
    id: "slate",
    badgeClass: "bg-active text-fg",
    dotClass: "bg-fg-muted",
    ringClass: "border-fg-faint"
  }
];

export function agentHash(agentId: string) {
  let hash = 0;
  for (let i = 0; i < agentId.length; i++) {
    hash = (hash * 31 + agentId.charCodeAt(i)) >>> 0;
  }
  return hash;
}

/** 根据 agent / expert ID 稳定分配视觉区分色，避免同屏多个 Agent 混为一团 */
export function getAgentAccent(agentId: string): AgentAccent {
  if (!agentId) return AGENT_ACCENTS[AGENT_ACCENTS.length - 1];
  return AGENT_ACCENTS[agentHash(agentId) % AGENT_ACCENTS.length];
}

/**
 * 续跑轮次的节点 ID 形如 r2_step_1；自动修复 / 复测节点会把轮次标记包在中间
 * （fix_r2_step_1ab12、reverifyr2_step_1_ab12）。模型自己的 layer2_style 等 ID 不代表新轮次。
 */
const ROUND_NODE_RE = /^(?:fix_|reverify)*r(\d+)_/;

/** 解析节点所属的对话轮次（首轮 = 1，每次跟进 +1） */
export function nodeRoundOf(nodeId: string): number {
  const matched = ROUND_NODE_RE.exec(nodeId);
  if (!matched) return 1;
  const round = Number(matched[1]);
  return Number.isFinite(round) && round >= 1 ? round : 1;
}

// A closed turn can outlive its last visible node event (legacy/replayed data).
// Do not promote that unknown outcome to contractual completion or failure.
export type VisualNodeStatus = DagNodeStatus | "unconfirmed";

export function expertDisplayName(id: string, catalogName?: string) {
  if (catalogName?.trim() && catalogName !== id) return catalogName;
  return id === "general-assistant" ? "通用助手" : catalogName || id || "主控 Agent";
}

export interface VisualNodeItem {
  node: NodeState;
  nodeId: string;
  title: string;
  expertId: string;
  agentName: string;
  agentAccent: AgentAccent;
  status: VisualNodeStatus;
  /** 所属对话轮次（首轮 = 1） */
  round: number;
  stage: number;
  row: number;
  dependsOn: string[];
  dependents: string[];
  isVerificationStep: boolean;
  progressPct: number;
  latestPhase: string;
  phaseCount: number;
  hasOutput: boolean;
  hasThinking: boolean;
}

export interface VisualEdge {
  id: string;
  from: string;
  to: string;
  fromStage: number;
  fromRow: number;
  toStage: number;
  toRow: number;
  state: "completed" | "active" | "failed" | "pending";
}

export interface AgentLane {
  expertId: string;
  name: string;
  description: string;
  domain: string;
  skills: string[];
  accent: AgentAccent;
  status: VisualNodeStatus;
  tasks: VisualNodeItem[];
  completedCount: number;
  runningCount: number;
  waitingApprovalCount: number;
  failedCount: number;
  totalCount: number;
  progressPct: number;
  activeTask: VisualNodeItem | null;
  latestActivity: string;
}

/** 画布上的一列阶段：归属于某一对话轮次，同一轮内保持拓扑顺序 */
export interface VisualStage {
  /** 所属对话轮次 */
  round: number;
  /** 该轮内的阶段序号（0 起） */
  indexInRound: number;
  nodes: VisualNodeItem[];
}

export interface VisualOverview {
  goalSummary: string;
  /** 阶段列：最新轮次在最前（顶部/最左），同一轮内按拓扑顺序递增 */
  stages: VisualStage[];
  /** 出现过节点的轮次（倒序，最新在前） */
  rounds: number[];
  nodes: VisualNodeItem[];
  nodeMap: Record<string, VisualNodeItem>;
  edges: VisualEdge[];
  agents: AgentLane[];
  totalTasks: number;
  completedTasks: number;
  runningTasks: number;
  waitingApprovalTasks: number;
  failedTasks: number;
  pendingTasks: number;
  overallProgressPct: number;
  isPlanning: boolean;
}

/**
 * 执行视图停靠到对话右侧时的建议宽度：阶段列与任务数越多面板越宽，
 * 单任务保持紧凑（380px），上限 880px（最终仍由 RightDock 按视口宽度约束）。
 */
export function suggestVisualDockWidth(overview: Pick<VisualOverview, "stages" | "totalTasks">): number {
  const stageColumns = Math.min(overview.stages.length, 3);
  const extraNodes = Math.min(Math.max(overview.totalTasks - 1, 0), 16);
  const width = 380 + Math.max(stageColumns - 1, 0) * 268 + extraNodes * 18;
  return Math.min(880, Math.max(380, width));
}

/** 估算单个节点的实时进度百分比，让执行中状态具有连续视觉反馈 */
export function estimateNodeProgress(node: NodeState): number {
  switch (node.status) {
    case "completed":
      return 100;
    case "failed":
      return 100;
    case "waiting_approval":
      return Math.min(85, Math.max(45, 35 + node.phases.length * 12));
    case "running": {
      const phaseScore = Math.min(55, node.phases.length * 14);
      const outputScore = node.output.length > 0 ? Math.min(25, Math.floor(node.output.length / 80) * 5 + 8) : 0;
      const thinkingScore = node.thinking.length > 0 ? 8 : 0;
      return Math.min(92, Math.max(15, 15 + phaseScore + outputScore + thinkingScore));
    }
    case "pending":
    default:
      return 0;
  }
}

/** 汇总一个 Agent 名下所有认领任务的优先级状态 */
function aggregateAgentStatus(tasks: VisualNodeItem[]): VisualNodeStatus {
  if (tasks.some((t) => t.status === "waiting_approval")) return "waiting_approval";
  if (tasks.some((t) => t.status === "running")) return "running";
  if (tasks.some((t) => t.status === "failed")) return "failed";
  if (tasks.length > 0 && tasks.every((t) => t.status === "completed")) return "completed";
  if (tasks.some((t) => t.status === "unconfirmed")) return "unconfirmed";
  return "pending";
}

/** 从 TaskDetail 与专家列表构建可视化编排图与 Agent 认领看板模型 */
export function buildTaskVisualOverview(
  detail: TaskDetail | undefined,
  experts: ExpertConfig[],
  taskStatus?: TaskSummary["status"]
): VisualOverview {
  const expertMap = new Map(experts.map((e) => [e.id, e]));
  const plans = (detail?.items ?? []).filter((it) => it.kind === "plan").map((it) => it.plan);
  const latestPlan = plans[plans.length - 1];
  const goalSummary = latestPlan?.goalSummary ?? "";

  // 按时间线出现顺序收集非系统业务节点，再补齐仅存在于 detail.nodes 的节点
  const orderedNodes: NodeState[] = [];
  const seen = new Set<string>();
  if (detail) {
    for (const item of detail.items) {
      if (item.kind !== "node" || seen.has(item.nodeId)) continue;
      const node = detail.nodes[item.nodeId];
      if (!node || isSystemNodeId(node.nodeId)) continue;
      seen.add(item.nodeId);
      orderedNodes.push(node);
    }
    for (const node of Object.values(detail.nodes)) {
      if (seen.has(node.nodeId) || isSystemNodeId(node.nodeId)) continue;
      seen.add(node.nodeId);
      orderedNodes.push(node);
    }
  }

  const validIds = new Set(orderedNodes.map((n) => n.nodeId));
  const rawDeps = new Map<string, string[]>();
  const dependentsMap = new Map<string, string[]>();

  for (const n of orderedNodes) {
    // The scheduler substitutes the retest for a failed dependency. A repair
    // has a trigger edge from the failure, not a requirement that it succeeded.
    const parents = n.repairOf ? [n.repairOf] : (n.dependsOn ?? []).map(id => {
      const retry = detail?.nodes[id]?.recoveredBy;
      return retry && validIds.has(retry) ? retry : id;
    });
    const deps = parents.filter((d) => validIds.has(d) && d !== n.nodeId);
    rawDeps.set(n.nodeId, deps);
    dependentsMap.set(n.nodeId, []);
  }
  for (const [id, deps] of rawDeps) {
    for (const dep of deps) {
      dependentsMap.get(dep)?.push(id);
    }
  }

  // 拓扑分层（防环保护）
  const stageCache = new Map<string, number>();
  const visiting = new Set<string>();
  const computeStage = (id: string): number => {
    const cached = stageCache.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const deps = rawDeps.get(id) ?? [];
    const stage = deps.length === 0 ? 0 : Math.max(...deps.map((d) => computeStage(d))) + 1;
    visiting.delete(id);
    stageCache.set(id, stage);
    return stage;
  };

  // 按「轮次 + 阶段」分桶：轮次之间没有依赖，续跑轮次的节点会各自落在本轮的阶段里
  const stageBuckets = new Map<number, Map<number, NodeState[]>>();
  for (const n of orderedNodes) {
    const round = nodeRoundOf(n.nodeId);
    const st = computeStage(n.nodeId);
    const roundBuckets = stageBuckets.get(round) ?? new Map<number, NodeState[]>();
    const bucket = roundBuckets.get(st) ?? [];
    bucket.push(n);
    roundBuckets.set(st, bucket);
    stageBuckets.set(round, roundBuckets);
  }

  // 最新轮次排在最前（画布最左/顶部），同一轮内阶段按拓扑顺序递增
  const rounds = [...stageBuckets.keys()].sort((a, b) => b - a);
  const stagePlan: Array<{ round: number; stage: number; indexInRound: number; nodes: NodeState[] }> = [];
  for (const round of rounds) {
    const roundBuckets = stageBuckets.get(round);
    if (!roundBuckets) continue;
    [...roundBuckets.keys()]
      .sort((a, b) => a - b)
      .forEach((stage, indexInRound) => {
        stagePlan.push({ round, stage, indexInRound, nodes: roundBuckets.get(stage) ?? [] });
      });
  }

  const stages: VisualStage[] = [];
  const nodeMap: Record<string, VisualNodeItem> = {};
  const visualNodes: VisualNodeItem[] = [];

  const isTerminalTask =
    taskStatus === "completed" ||
    taskStatus === "failed" ||
    taskStatus === "cancelled" ||
    taskStatus === "interrupted";

  for (const { round, stage, indexInRound, nodes } of stagePlan) {
    const stageItems: VisualNodeItem[] = nodes.map((n, rowIdx) => {
      const exp = expertMap.get(n.expertId);
      const agentName = expertDisplayName(n.expertId, exp?.name);
      // 任务本身已处于终态（如已完成/中断/取消或历史事件被裁剪）时，不允许子节点继续显示「执行中」
      const effectiveStatus: VisualNodeStatus =
        (isTerminalTask || taskStatus === "waiting_input") &&
        (n.status === "running" || n.status === "waiting_approval" || n.status === "pending")
          ? "unconfirmed"
          : n.status;
      const item: VisualNodeItem = {
        node: n,
        nodeId: n.nodeId,
        title: n.title,
        expertId: n.expertId || "default-agent",
        agentName,
        agentAccent: getAgentAccent(n.expertId || "default-agent"),
        status: effectiveStatus,
        round,
        stage,
        row: rowIdx,
        dependsOn: rawDeps.get(n.nodeId) ?? [],
        dependents: dependentsMap.get(n.nodeId) ?? [],
        isVerificationStep: Boolean(n.isVerificationStep),
        progressPct: effectiveStatus === "unconfirmed" ? 0 : estimateNodeProgress(n),
        latestPhase: n.phases[n.phases.length - 1] ?? "",
        phaseCount: n.steps?.filter(step => step.kind === "tool").length || n.phases.length,
        hasOutput: Boolean(n.output.trim()),
        hasThinking: Boolean(n.thinking.trim())
      };
      nodeMap[item.nodeId] = item;
      visualNodes.push(item);
      return item;
    });
    if (stageItems.length > 0) stages.push({ round, indexInRound, nodes: stageItems });
  }

  // 构建依赖连线
  const edges: VisualEdge[] = [];
  for (const target of visualNodes) {
    for (const fromId of target.dependsOn) {
      const source = nodeMap[fromId];
      if (!source) continue;
      const edgeState: VisualEdge["state"] =
        source.status === "failed"
          ? "failed"
          : source.status === "completed" && (target.status === "completed" || target.status === "running" || target.status === "waiting_approval")
            ? "completed"
            : source.status === "running" || source.status === "waiting_approval"
              ? "active"
              : "pending";
      edges.push({
        id: `${fromId}->${target.nodeId}`,
        from: fromId,
        to: target.nodeId,
        fromStage: source.stage,
        fromRow: source.row,
        toStage: target.stage,
        toRow: target.row,
        state: edgeState
      });
    }
  }

  // 按 Agent 聚合认领任务：同一 Agent 内最新轮次排前，Agent 之间也按最新轮次倒序（稳定排序）
  const agentOrder: string[] = [];
  const agentTasks = new Map<string, VisualNodeItem[]>();
  for (const item of visualNodes) {
    if (!agentTasks.has(item.expertId)) {
      agentOrder.push(item.expertId);
      agentTasks.set(item.expertId, []);
    }
    agentTasks.get(item.expertId)!.push(item);
  }

  const sortedAgentOrder = agentOrder
    .map((expertId, index) => {
      const tasks = agentTasks.get(expertId) ?? [];
      return {
        expertId,
        index,
        latestRound: tasks.reduce((max, t) => Math.max(max, t.round), 1)
      };
    })
    .sort((a, b) => b.latestRound - a.latestRound || a.index - b.index)
    .map((entry) => entry.expertId);

  const agents: AgentLane[] = sortedAgentOrder.map((expertId) => {
    // 最新轮次的任务置顶展示（同轮内保持计划顺序）
    const tasks = [...(agentTasks.get(expertId) ?? [])].sort((a, b) => b.round - a.round);
    const exp = expertMap.get(expertId);
    const completedCount = tasks.filter((t) => t.status === "completed").length;
    const runningCount = tasks.filter((t) => t.status === "running").length;
    const waitingApprovalCount = tasks.filter((t) => t.status === "waiting_approval").length;
    const failedCount = tasks.filter((t) => t.status === "failed").length;
    const progressPct =
      tasks.length === 0
        ? 0
        : Math.round(tasks.reduce((sum, t) => sum + t.progressPct, 0) / tasks.length);
    const activeTask =
      tasks.find((t) => t.status === "waiting_approval") ??
      tasks.find((t) => t.status === "running") ??
      tasks.find((t) => t.status === "failed") ??
      tasks[0] ??
      null;
    const latestActivity =
      activeTask?.latestPhase ||
      (activeTask?.status === "waiting_approval"
        ? "等待人工审批确认"
        : activeTask?.status === "running"
          ? `正在执行「${activeTask.title}」`
          : activeTask?.status === "completed"
            ? `已完成 ${completedCount}/${tasks.length} 项任务`
            : activeTask?.status === "failed"
              ? `执行失败：${activeTask.title}`
              : "等待前置依赖完成");

    return {
      expertId,
      name: exp?.name ?? expertId,
      description: exp?.description ?? "",
      domain: exp?.domain ?? "",
      skills: exp?.skills ?? [],
      accent: getAgentAccent(expertId),
      status: aggregateAgentStatus(tasks),
      tasks,
      completedCount,
      runningCount,
      waitingApprovalCount,
      failedCount,
      totalCount: tasks.length,
      progressPct,
      activeTask,
      latestActivity
    };
  });

  const totalTasks = visualNodes.length;
  const completedTasks = visualNodes.filter((n) => n.status === "completed").length;
  const runningTasks = visualNodes.filter((n) => n.status === "running").length;
  const waitingApprovalTasks = visualNodes.filter((n) => n.status === "waiting_approval").length;
  const failedTasks = visualNodes.filter((n) => n.status === "failed").length;
  const pendingTasks = visualNodes.filter((n) => n.status === "pending").length;

  const overallProgressPct =
    totalTasks > 0
      ? Math.round(visualNodes.reduce((sum, n) => sum + n.progressPct, 0) / totalTasks)
      : taskStatus === "completed"
        ? 100
        : taskStatus === "running"
          ? 15
          : 0;

  const isPlanning = totalTasks === 0 && (taskStatus === "running" || taskStatus === "queued");

  return {
    goalSummary,
    stages,
    rounds,
    nodes: visualNodes,
    nodeMap,
    edges,
    agents,
    totalTasks,
    completedTasks,
    runningTasks,
    waitingApprovalTasks,
    failedTasks,
    pendingTasks,
    overallProgressPct,
    isPlanning
  };
}

export interface SwarmActionItem {
  id: string;
  kind: EphemeralSwarmActionKind;
  timestamp: number;
  round: number;
  actorId: string;
  actorName: string;
  /** agent = 临时子 Agent；node = 执行该动作的 DAG 节点（主控/专家节点） */
  actorKind: "agent" | "node" | "unknown";
  taskId?: string;
  taskTitle?: string;
  summary?: string;
  status?: "completed" | "failed" | "cancelled";
  role?: "lead" | "worker";
  /** 动作来源：DAG 主控调度 / 临时子 Agent 协同 */
  source?: "orchestrator" | "swarm";
}

/**
 * 把临时 Agent 的发送任务 / 认领任务动作整理成可展示的时间线。
 * 发布者可能不是临时 Agent，而是正在执行子任务的 DAG 节点（如 step_2），
 * 因此会先查临时 Agent 名称，再回退到 DAG 节点标题。
 */
export function buildSwarmActions(
  swarm: EphemeralSwarmView | undefined,
  nodeMap: Record<string, VisualNodeItem>
): SwarmActionItem[] {
  if (!swarm) return [];
  const agentNames = new Map(swarm.agents.map((agent) => [agent.id, agent.name]));
  const resolveActor = (agentId: string | undefined, fallbackName?: string) => {
    if (agentId) {
      const agentName = agentNames.get(agentId);
      if (agentName) return { actorId: agentId, actorName: agentName, actorKind: "agent" as const };
      const node = nodeMap[agentId];
      if (node) return { actorId: agentId, actorName: node.title, actorKind: "node" as const };
    }
    if (fallbackName) {
      return { actorId: agentId ?? "", actorName: fallbackName, actorKind: "unknown" as const };
    }
    return { actorId: agentId ?? "", actorName: agentId ?? "", actorKind: "unknown" as const };
  };

  const recorded = swarm.actions ?? [];
  if (recorded.length > 0) {
    return recorded.map((action) => {
      const actor = resolveActor(action.agentId, action.agentName);
      return {
        id: action.id,
        kind: action.kind,
        timestamp: action.timestamp,
        round: action.round ?? 1,
        ...actor,
        taskId: action.boardTaskId,
        taskTitle: action.title,
        summary: action.summary,
        status: action.status,
        role: action.role,
        source: "swarm"
      };
    });
  }

  // 兼容旧版保存的详情快照：没有动作时间线时，从任务板的发布者 / 认领者回退推导
  const fallback: SwarmActionItem[] = [];
  for (const task of swarm.tasks) {
    fallback.push({
      id: `fallback_publish:${task.id}`,
      kind: "task_published",
      timestamp: 0,
      round: task.round ?? 1,
      ...resolveActor(task.publisherAgentId),
      taskId: task.id,
      taskTitle: task.title,
      source: "swarm"
    });
    if (task.claimedByAgentId || task.claimedByName) {
      fallback.push({
        id: `fallback_claim:${task.id}`,
        kind: "task_claimed",
        timestamp: 0,
        round: task.round ?? 1,
        ...resolveActor(task.claimedByAgentId, task.claimedByName),
        taskId: task.id,
        taskTitle: task.title,
        source: "swarm"
      });
    }
  }
  return fallback;
}

/**
 * 把 DAG 中「主控派发节点 / 专家认领节点」也映射成发送、认领动作，
 * 这样没有临时子 Agent 的普通多节点任务，Agent 认领页同样能看到完整调度动作。
 */
export function buildDagCoordinationActions(overview: VisualOverview): SwarmActionItem[] {
  const actions: SwarmActionItem[] = [];
  for (const node of overview.nodes) {
    actions.push({
      id: `dag_send:${node.nodeId}`,
      kind: "task_published",
      timestamp: node.node.dispatchedAt ?? node.node.startedAt ?? node.node.updatedAt ?? 0,
      round: node.round,
      actorId: "orchestrator",
      actorName: "主控",
      actorKind: "unknown",
      taskId: node.nodeId,
      taskTitle: node.title,
      source: "orchestrator"
    });
    if (node.node.startedAt !== undefined || node.status !== "pending") {
      actions.push({
        id: `dag_claim:${node.nodeId}`,
        kind: "task_claimed",
        timestamp: node.node.startedAt ?? node.node.updatedAt ?? 0,
        round: node.round,
        actorId: node.expertId,
        actorName: node.agentName,
        actorKind: "agent",
        taskId: node.nodeId,
        taskTitle: node.title,
        source: "orchestrator"
      });
    }
  }
  return actions;
}

export interface GroupAgentCard {
  botId: string;
  name: string;
  avatar: string;
  persona: string;
  status: GroupMemberState;
  replying: boolean;
  claimedTaskPrompt: string;
  latestProgress: string;
  progressFeed: Array<{ id: number; content: string; createdAt: number }>;
  resultPreview: string;
  taskId: string | null;
  workerId: string | null;
  branchName: string | null;
  round: number;
  queuedInstructions: number;
  accent: AgentAccent;
  progressPct: number;
}

/** 聊天正文不能证明归属。批次只记录已创建的任务，任务板另看实际认领人。 */
function groupDispatches(messages: GroupMessageView[]) {
  return messages.flatMap(({ sender, meta, createdAt }) => {
    if (sender !== "system" || !meta?.taskSessionBatch || meta.mode === "chat" ||
      meta.mode === "board" || !Array.isArray(meta.dispatches)) return [];
    return meta.dispatches.filter(d => d.taskId).map((d, index) => ({
      ...d, createdAt, prompt: meta.goals?.[index] ?? meta.prompt ?? ""
    }));
  }).reverse();
}

/** 为群聊多机器人协作构建可视化的 Agent 认领与实时进度卡片 */
export function buildGroupVisualAgents(
  group: GroupInfo,
  bots: BotInfo[],
  statuses: GroupMemberStatus[],
  workers: WorkerInfo[],
  messages: GroupMessageView[],
  boardTasks: GroupBoardTaskView[] = [],
  discussions: readonly { botId: string }[] = []
): GroupAgentCard[] {
  const botMap = new Map(bots.map((b) => [b.id, b]));
  const statusMap = new Map(statuses.map((s) => [s.botId, s]));
  const history = messages.filter(m => m.groupId === group.id);
  const dispatches = groupDispatches(history);
  const claims = boardTasks.filter(t => t.groupId === group.id && t.claimedByBotId && t.taskId)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const available = workers.filter(w => w.groupId === group.id && w.taskId && w.state !== "released" && !w.releasedAt)
    .sort((a, b) => b.updatedAt - a.updatedAt);

  return group.memberIds.map((botId) => {
    const bot = botMap.get(botId);
    const st = statusMap.get(botId);
    const botName = bot?.name ?? botId;
    const ownWorkers = available.filter(w => w.botId === botId);
    const live = ownWorkers.find(w => w.state !== "released" && isActiveGroupTask(w.state));
    const ownClaims = claims.filter(t => t.claimedByBotId === botId);
    const claim = ownClaims.find(t => ["claimed", "running", "submitted", "queued"].includes(t.status));
    const ownDispatches = dispatches.filter(d => d.botId === botId);
    const activeId = st?.taskId && isActiveGroupTask(st.status) ? st.taskId : live?.taskId ?? claim?.taskId;
    const latest = ownDispatches[0];
    const newDispatch = latest && latest.createdAt > Math.max(st?.updatedAt ?? 0, ownWorkers[0]?.updatedAt ?? 0);
    const candidate = activeId ?? (newDispatch ? latest.taskId : st?.taskId ?? ownWorkers[0]?.taskId ?? latest?.taskId);
    const dispatch = ownDispatches.find(d => d.taskId === candidate);
    const board = ownClaims.find(t => t.taskId === candidate);
    const matchedWorker = ownWorkers.find(w => w.taskId === candidate);
    const ownMessages = history.filter(m => m.botId === botId);
    const discussion = ownMessages.filter(m => terminalDiscussionKey(m) !== undefined).at(-1);
    const replying = discussions.some(stream => stream.botId === botId) || (!st?.taskId && st?.status === "running");
    // group.members 重连时会恢复上一次执行。后续讨论不沿用它的结果、分支和详情入口。
    const updatedAt = Math.max(st?.taskId === candidate ? st?.updatedAt ?? 0 : 0,
      matchedWorker?.updatedAt ?? 0, dispatch?.createdAt ?? 0, board?.updatedAt ?? 0);
    const superseded = replying || (discussion && discussion.createdAt > updatedAt);
    const taskId = !activeId && superseded ? null : candidate ?? null;
    const worker = taskId ? matchedWorker : undefined;
    const botMessages = taskId ? currentGroupTaskRound(ownMessages.filter(m => m.taskId === taskId)) : [];
    const goal = botMessages.find(m => m.meta?.kind === "plan")?.meta?.goalSummary;
    const claimedTaskPrompt = taskId ? board?.title || dispatch?.prompt || goal || "" : "";
    const progressMsgs = botMessages
      .filter((m) => m.kind === "progress" || m.kind === "approval" || m.meta?.boardAction === "progress")
      .slice(-4)
      .map((m) => ({ id: m.id, content: m.content, createdAt: m.createdAt }));
    const lastResultMsg = [...botMessages].reverse().find((m) => m.kind === "result");
    const resultPreview =
      typeof lastResultMsg?.meta?.result === "string"
        ? lastResultMsg.meta.result
        : lastResultMsg?.content ?? "";

    const outcome = lastResultMsg && (groupTaskOutcome(lastResultMsg.meta?.status) ??
      (lastResultMsg.meta?.error ? "failed" : "completed"));
    const workerStatus = worker?.state !== "released" ? worker?.state : undefined;
    const dispatchStatus = groupTaskOutcome(dispatch?.status) ?? (dispatch?.status === "queued" ? "queued" : "running");
    const status: GroupMemberState = !taskId ? "idle"
      : st?.taskId === taskId ? st.status
      : outcome ?? workerStatus ?? dispatchStatus;
    const progressPct = status === "completed" ? 100
      : status === "running" && board?.taskId === taskId ? reportedPercent(board?.progress?.at(-1)?.percent) ?? 0 : 0;

    return {
      botId,
      name: botName,
      avatar: bot?.avatar ?? "bot",
      persona: bot?.persona ?? "",
      status,
      replying: replying && !taskId,
      claimedTaskPrompt,
      latestProgress: progressMsgs.at(-1)?.content ?? "",
      progressFeed: progressMsgs,
      resultPreview,
      taskId,
      workerId: worker?.id ?? null,
      branchName: worker?.branchName ?? null,
      round: worker?.round ?? 0,
      queuedInstructions: worker?.queuedInstructions ?? 0,
      accent: getAgentAccent(botId),
      progressPct
    };
  });
}

/** 格式化节点运行时长 */
export function formatNodeDuration(startedAt?: number, completedAt?: number, now = Date.now()): string {
  if (!startedAt) return "";
  const end = completedAt ?? now;
  const diffSec = Math.max(0, Math.floor((end - startedAt) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const min = Math.floor(diffSec / 60);
  const sec = diffSec % 60;
  return `${min}m ${sec}s`;
}
