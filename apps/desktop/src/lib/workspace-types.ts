import { applyWorkflowEvent, type EditableWorkflow, type WorkflowNotice } from "./workflow-state";
import { isStandaloneGitApproval } from "./decision-queue";
import { proposeRoundAnswer, settleRoundAnswer, type FinalAnswerView } from "./task-answer";
export type { FinalAnswerView } from "./task-answer";
/**
 * 桌面端工作台视图模型：任务列表 / 任务时间线 / 审批。
 * 仅做展示态聚合，不含业务逻辑（核壳分离基线），全部事实来自 Daemon 事件。
 */
import { FileDeliverySchema, TaskInputSchema, TurnFollowUpSchema, type FileDelivery, type TaskInput, type TurnFollowUp } from "@myagent/protocol-sdk";
import { mergeComputerAction } from "./computer-preview";
import type { AttachmentDisplay } from "./document-attachments";
import type { DagExecutionPlan, DagNodeStatus, ExpertConfig, LogicalModel, ModelRetryEvent, TaskModelChoice, TaskModelOption, WorkflowRevision } from "@myagent/protocol-sdk";

export interface TaskSummary {
  gitOutcome?: import("@myagent/protocol-sdk").GitTurnOutcome;
  untrustedEvent?: boolean | number;
  parentTaskId?: string | null;
  id: string;
  returnAttemptId?: string;
  prompt: string;
  title?: string | null;
  workerId?: string | null;
  groupId?: string | null;
  botId?: string | null;
  workspacePath: string;
  /** 附加根：各自独立 Git 仓库，直接访问原目录、无工作树隔离；缺省 = 单根 */
  extraRoots?: string[];
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted" | "waiting_input";
  createdAt: number;
  updatedAt: number;
  isolation?: "local" | "worktree";
  worktreePath?: string | null;
  branchName?: string | null;
  baseRef?: string | null;
  worktreeState?: "active" | "applied" | "discarded" | null;
  round?: number;
  attachmentIds?: string[];
  modelChoice?: TaskModelChoice;
  pinnedModelId?: string;
  workerReleased?: boolean;
  modelName?: string;
  modelSource?: TaskModelOption["source"];
}

export interface ApprovalItem {
  approvalId: string;
  canAlwaysAllow?: true;
  canResumeWithFullAccess?: true;
  taskId: string;
  riskLevel?: "medium" | "high";
  actionType: string;
  summary: string;
  payload: {
    args?: unknown;
    command?: string;
    serverName?: string;
    toolName?: string;
    readOnlyMcp?: boolean;
    filePath?: string;
    unifiedDiff?: string;
    rootPath?: string;
    rootName?: string;
    externalOutput?: true;
    outputBytes?: number;
    escalated?: true;
    justification?: string;
    plan?: DagExecutionPlan;
    round?: number;
    workerId?: string;
    instructionId?: number;
    branch?: string;
    tree?: string;
    parent?: string;
    frontApp?: string;
    x?: number;
    y?: number;
    text?: string;
    keys?: string;
    direction?: "up" | "down" | "left" | "right";
    amount?: number;
    reason?: string;
    source?: "agent" | "remote";
    toX?: number;
    toY?: number;
    ms?: number;
    bundleId?: string;
    button?: "left" | "right" | "middle";
    clicks?: 1 | 2 | 3;
    mode?: "view" | "control";
    durationMinutes?: number;
    planId?: string;
    planFingerprint?: string;
    action?: "commit" | "merge" | "push" | "discard" | "integrate";
    repoId?: string;
    repoName?: string;
    repoPath?: string;
    botName?: string;
    identity?: string;
    conversation?: string;
    chatSessionId?: string;
    taskId?: string;
    key?: string;
    message?: string;
    effects?: import("@myagent/protocol-sdk").GitOperationPlan["effects"];
    excludes?: import("@myagent/protocol-sdk").GitPlanExclusion[];
    details?: import("@myagent/protocol-sdk").GitOperationTargetPlan[];
    gitPlan?: import("@myagent/protocol-sdk").GitOperationPlan;
    targets?: Array<{
      targetKey?: string;
      paths?: string[];
      worktreePath?: string;
      branch?: string;
      sourceBranch?: string;
      targetBranch?: string;
      remote?: string;
      remoteBranch?: string;
      source?: string;
      filesCount?: number;
      untrackedCount?: number;
      requiresSecondConfirm?: boolean;
      targetProtected?: boolean;
    }>;
    excludesSummary?: string;
    expiresAt?: number;
    stale?: boolean;
    clarification?: {
      reason: "multiple_repos" | "ambiguous_scope" | "target_missing" | "target_inaccessible";
      candidates: Array<{ repoId: string; label: string; subtitle?: string }>;
    };
  };
  createdAt?: number;
}

export interface NodeState {
  nodeId: string;
  title: string;
  expertId: string;
  status: DagNodeStatus;
  output: string;
  /** 模型正式输出正文（不含系统状态横幅；用于任务完成后的最终结果展示） */
  resultText: string;
  /** 模型思考过程（reasoning 流） */
  thinking: string;
  /** 阶段性进展记录（工具调用等实时汇报） */
  phases: string[];
  /** 认领该任务时的具体执行指令与验收标准 */
  instruction?: string;
  planSource?: "agent" | "direct" | "fallback";
  revision?: WorkflowRevision;
  attempt?: number;
  previousRuns?: Array<Pick<NodeState, "instruction" | "failureSummary" | "startedAt" | "completedAt"> & {
    steps?: Extract<NodeStep, { kind: "tool" }>[];
  }>;
  failureSummary?: string;
  skipped?: boolean;
  skippedByUser?: boolean;
  autoSkipped?: boolean;
  /** A failed verification triggers repair without being a successful dependency. */
  repairOf?: string;
  recoveredBy?: string;
  /** 前置依赖的节点 ID 列表 */
  dependsOn?: string[];
  /** 是否为验证步骤（测试 / 编译 / 审计） */
  isVerificationStep?: boolean;
  /** 主控把该节点派发给 Agent 的时间戳（计划生成时间） */
  dispatchedAt?: number;
  /** 节点首次进入 running 时的时间戳 */
  startedAt?: number;
  /** 节点完成或失败时的时间戳 */
  completedAt?: number;
  /** 最近一次事件更新时间戳 */
  updatedAt?: number;
  modelRetry?: ModelRetryEvent;
  contextCompacting?: boolean;
  retryCount?: number;
  /** 按时间顺序记录的执行步骤（思考 / 工具调用 / 正文交错），用于 Claude / Codex 式过程流展示 */
  steps?: NodeStep[];
}

/** 节点内的单个执行步骤：同一类型的连续增量会合并到同一步骤 */
export type NodeStep =
  | { kind: "thinking"; text: string; startedAt: number; endedAt?: number }
  | {
      kind: "tool";
      /** 引擎下发的 toolCallId（老引擎没有该字段） */
      callId?: string;
      /** Only the daemon's tool-result can confirm success, not the next text chunk. */
      reported?: true;
      label: string;
      status: "running" | "completed" | "failed";
      startedAt: number;
      endedAt?: number;
    }
  | { kind: "text"; text: string; startedAt: number; endedAt?: number };

/** 关闭仍在进行中的步骤：新步骤开始或节点结束时调用（老引擎没有 tool-result 事件，以此推断工具已返回） */
function closeOpenSteps(steps: NodeStep[], ts: number, failed = false): NodeStep[] {
  let changed = false;
  const next = steps.map((step, idx) => {
    if (step.kind === "tool" && step.status === "running") {
      changed = true;
      const isLast = idx === steps.length - 1;
      return { ...step, status: failed && isLast ? ("failed" as const) : ("completed" as const), endedAt: step.endedAt ?? ts };
    }
    if ((step.kind === "thinking" || step.kind === "text") && step.endedAt === undefined) {
      changed = true;
      return { ...step, endedAt: ts };
    }
    return step;
  });
  return changed ? next : steps;
}

/** 把一次 node_update 增量归并进步骤序列 */
export function appendNodeSteps(
  prev: NodeStep[],
  input: {
    ts: number;
    thinkingChunk?: string;
    phase?: string;
    toolCallId?: string;
    toolStatus?: "completed" | "failed";
    textChunk?: string;
    status?: DagNodeStatus;
  }
): NodeStep[] {
  let steps = prev;
  const { ts } = input;
  const last = () => steps[steps.length - 1];

  if (input.toolStatus && input.toolCallId) {
    const idx = steps.findIndex((s) => s.kind === "tool" && s.callId === input.toolCallId);
    if (idx >= 0) {
      const step = steps[idx] as Extract<NodeStep, { kind: "tool" }>;
      steps = steps.slice();
      steps[idx] = { ...step, status: input.toolStatus, endedAt: ts, reported: true };
    }
  }
  if (input.thinkingChunk) {
    const cur = last();
    if (cur?.kind === "thinking" && cur.endedAt === undefined) {
      steps = [...steps.slice(0, -1), { ...cur, text: cur.text + input.thinkingChunk }];
    } else {
      steps = [...closeOpenSteps(steps, ts), { kind: "thinking", text: input.thinkingChunk, startedAt: ts }];
    }
  }
  if (input.phase) {
    // 新工具调用开始：之前的思考 / 正文段落结束；并行工具调用（有 callId）不强制关闭彼此
    const closed = input.toolCallId
      ? steps.map((s) => ((s.kind === "thinking" || s.kind === "text") && s.endedAt === undefined ? { ...s, endedAt: ts } : s))
      : closeOpenSteps(steps, ts);
    steps = [...closed, { kind: "tool", callId: input.toolCallId, label: input.phase, status: "running", startedAt: ts }];
  }
  if (input.textChunk) {
    const cur = last();
    if (cur?.kind === "text" && cur.endedAt === undefined) {
      steps = [...steps.slice(0, -1), { ...cur, text: cur.text + input.textChunk }];
    } else {
      steps = [...closeOpenSteps(steps, ts), { kind: "text", text: input.textChunk, startedAt: ts }];
    }
  }
  if (input.status === "completed" || input.status === "failed") {
    steps = closeOpenSteps(steps, ts, input.status !== "completed");
  }
  return steps;
}

const SYSTEM_NODE_RE = /^(?:r\d+_)?(?:planner|summary|orchestrator(?:-.*)?)$/;
// Older daemons included one numbered continuation banner per tool step.
const CONTEXT_BANNER_RE = /^\s*(?:↪\s*\[继续执行\s+[^\]\n]+\]|🗜️?\s*\[上下文已压缩\])[^\n]*\s*$/;
const STATUS_BANNER_LINE_RE =
  /^\s*(?:🧠\s*\[主控强模型\]|📋\s*\[计划生成完毕\]|🧭\s*\[路由纠正\]|▶\s*\[启动节点\s|✅\s*\[节点完成\s|🏁\s*\[DAG 编排流水线|⚠️\s*(?:\[验证未通过\]|前置依赖节点执行失败)|⏹\s*(?:\[节点已取消\s|\[任务已取消\]|任务已取消)|❌\s*(?:\[节点执行异常\s|\[编排器异常\]|\[本轮全部节点失败\])|🔄\s*\[触发自动修复闭环\]|🛑\s*(?:\[自愈终止\]|\[无法自动修复\])|⏸\s*\[计划已驳回).*$/;

/** 判断是否为系统编排控制节点（规划 / 汇总 / 异常），而非业务专家产出节点 */
export function isSystemNodeId(nodeId: string): boolean {
  return SYSTEM_NODE_RE.test(nodeId);
}

/** 清理历史任务 output 中混入的系统状态横幅，还原纯净正文 */
export function stripStatusBanners(raw: string): string {
  return raw
    .split("\n")
    .filter((line) => !STATUS_BANNER_LINE_RE.test(line) && !CONTEXT_BANNER_RE.test(line))
    .join("\n")
    .trim();
}

/** 获取节点的纯净正文输出（优先新字段 resultText，兼容历史任务回放） */
export function getNodeResultText(node: NodeState): string {
  const direct = node.resultText.trim();
  // An empty answer is valid for a status-only step. Only legacy snapshots lack a parsed timeline.
  if (direct || node.steps !== undefined) return direct;
  return stripStatusBanners(node.output);
}

/** 验证节点的结论标记属于内部证据，不进用户答案 */
const VERIFY_MARKER_RE = /\[VERIFY_(?:PASSED|FAILED)\]/g;

/**
 * 取某一轮对话的最终答案（Codex 语义：一轮一份，直接是 Markdown 正文）。
 * 没有收到 daemon 的最终答案时返回空串，调用方回退到节点正文拼接（兼容老 daemon / 历史回放）。
 */
export function getFinalAnswer(detail: TaskDetail | undefined, round: number): string {
  const entry = detail?.finalAnswers?.[round];
  if (!entry) return "";
  return entry.text.replace(VERIFY_MARKER_RE, "").trim();
}

/** 读取某一轮由 daemon 下发的阶段完成摘要与下一步问题提示。 */
export function getTurnFollowUp(detail: TaskDetail | undefined, round: number): TurnFollowUp | undefined {
  return detail?.roundFollowUps?.[round];
}

export type TurnEndStatus = Exclude<TaskSummary["status"], "running" | "queued">;

export function turnEndStatus(value: unknown): TurnEndStatus {
  return value === "completed" || value === "cancelled" || value === "interrupted" || value === "waiting_input" ? value : "failed";
}

export type TimelineItem =
  | { kind: "plan"; plan: DagExecutionPlan }
  | { kind: "node"; nodeId: string }
  | { kind: "terminal"; id: string; text: string; sandboxId?: string; toolCallId?: string }
  | { kind: "guardian-review"; approvalId: string; round: number; path: string; status: "inProgress" | "approved" | "denied" | "timedOut" | "aborted" }
  | { kind: "approval"; approval: ApprovalItem; resolved?: boolean; expired?: boolean; approved?: boolean; feedback?: string; reviewer?: "local-rules" | "codex-guardian" }
  | { kind: "job"; jobId: string; command: string; status: string; exitCode: number | null }
  | { kind: "follow_up"; prompt: string; round: number; attachmentIds?: string[] }
  | { kind: "vision"; summary: string; attachmentIds: string[] }
  | { kind: "artifact"; artifact: AttachmentDisplay; round?: number }
  | {
      kind: "worktree";
      action: "created" | "committed" | "applied" | "discarded";
      branch: string;
      worktreePath?: string;
      baseRef?: string;
      changedFiles?: number;
      hasChanges?: boolean;
    }
  | { kind: "finished"; status: TurnEndStatus; error?: string; failureReport?: true; receiptSummary?: string; files?: FileDelivery };

export interface WorktreeView {
  branch: string;
  worktreePath: string;
  baseRef: string;
  state: "active" | "applied" | "discarded";
  changedFiles?: number;
  hasChanges?: boolean;
}

export interface EphemeralAgentView {
  id: string;
  collaboratorId?: string;
  name: string;
  role: "lead" | "worker";
  parentAgentId: string;
  depth: number;
  capabilities: string[];
  status: "idle" | "busy" | "destroyed";
  /** 创建该 Agent 的对话轮次（首轮 = 1，每次跟进 +1） */
  round?: number;
}

export interface EphemeralProgressView {
  phase: string;
  summary: string;
  percent?: number;
  timestamp?: number;
}

export interface EphemeralBoardTaskView {
  id: string;
  title: string;
  publisherAgentId: string;
  assigneeAgentId?: string;
  dependsOn: string[];
  status: "open" | "claimed" | "running" | "completed" | "failed" | "cancelled";
  claimedByAgentId?: string;
  claimedByName?: string;
  progress: EphemeralProgressView[];
  outputSummary?: string;
  error?: string;
  /** 发布该任务板的对话轮次（首轮 = 1，每次跟进 +1） */
  round?: number;
}

/** 临时多 Agent 协调动作：任务发送 / 认领、Agent 创建 / 销毁等（用于执行视图的调度时间线） */
export type EphemeralSwarmActionKind =
  | "agent_created"
  | "agent_destroyed"
  | "task_published"
  | "task_claimed"
  | "task_started"
  | "task_progress"
  | "task_finished";

export interface EphemeralSwarmAction {
  id: string;
  kind: EphemeralSwarmActionKind;
  timestamp: number;
  round?: number;
  /** 发起动作的 Agent / 节点 ID */
  agentId?: string;
  agentName?: string;
  /** 对应的任务板条目 */
  boardTaskId?: string;
  title?: string;
  summary?: string;
  role?: "lead" | "worker";
  status?: "completed" | "failed" | "cancelled";
}

export interface EphemeralSwarmView {
  agents: EphemeralAgentView[];
  tasks: EphemeralBoardTaskView[];
  /** 按发生顺序记录的任务发送 / 认领动作 */
  actions?: EphemeralSwarmAction[];
  destroyed: boolean;
  destroyedCount: number;
  destroyReason?: string;
  /** 自动销毁发生的对话轮次 */
  destroyedRound?: number;
}

export interface ComputerActionEntry {
  actionId: string;
  taskId: string;
  actionType: string;
  status: "awaiting_approval" | "running" | "completed" | "failed";
  frontApp: string;
  round: number;
  rejected?: boolean;
  failureHint?: string;
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  logicalWidth?: number;
  logicalHeight?: number;
  screenshotDataUrl?: string;
  capturedAt?: number;
  timestamp: number;
}

export interface TaskDetail {
  items: TimelineItem[];
  nodes: Record<string, NodeState>;
  lastSeq: number;
  loaded: boolean;
  historyPruned?: boolean;
  syncError?: string;
  finished?: TurnEndStatus;
  activeAttemptId?: string;
  editableWorkflow?: EditableWorkflow;
  /** Last round that actually exposed interactive controls, including after settlement. */
  workflowRound?: number;
  workflowLog?: WorkflowNotice[];
  input?: TaskInput;
  worktree?: WorktreeView;
  swarm?: EphemeralSwarmView;
  computerActions?: ComputerActionEntry[];
  computerRound?: number;
  /** 按对话轮次存一份最终答案（daemon 的 task.final_answer / task.finished.finalAnswer） */
  finalAnswers?: Record<number, FinalAnswerView>;
  /** 按对话轮次存阶段完成摘要与上下文下一步提示（daemon 的 followUp 字段） */
  roundFollowUps?: Record<number, TurnFollowUp>;
}

export function emptyDetail(loaded = false): TaskDetail {
  return { items: [], nodes: {}, lastSeq: 0, loaded };
}

let terminalSeq = 0;

/** 只替换断流步骤的正文，保留先前的步骤、工具与时间戳。 */
function correctStepText(steps: NodeStep[], removeChars: number, text: string): NodeStep[] {
  const next = steps.slice();
  for (let i = next.length - 1; i >= 0 && removeChars > 0; i--) {
    const step = next[i];
    if (step.kind !== "text") continue;
    const keep = Math.max(0, step.text.length - removeChars);
    removeChars -= step.text.length - keep;
    const corrected = step.text.slice(0, keep) + text;
    if (corrected) next[i] = { ...step, text: corrected };
    else next.splice(i, 1);
    text = "";
  }
  return next;
}

/** 当前对话轮次：首轮 = 1，之后每一条 follow_up 增一轮（与时间线分轮完全一致） */
function currentRound(detail: TaskDetail): number {
  let round = 1;
  for (const item of detail.items) if (item.kind === "follow_up") round = item.round || round + 1;
  return round;
}

/** 某一轮被编辑 / 撤回覆盖后，丢弃该轮及之后的按轮缓存（旧答案 / 下一步提示已不对应当前时间线） */
function dropFromRound<T>(
  map: Record<number, T> | undefined,
  round: unknown
): Record<number, T> | undefined {
  if (!map) return map;
  const from = typeof round === "number" && round > 0 ? round : 1;
  const kept = Object.entries(map).filter(([key]) => Number(key) < from);
  if (kept.length === Object.keys(map).length) return map;
  if (kept.length === 0) return undefined;
  return Object.fromEntries(kept) as Record<number, T>;
}

function parseTurnFollowUp(raw: unknown): TurnFollowUp | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const parsed = TurnFollowUpSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** 记录一条临时 Agent 协调动作；同一任务/Agent 的同一动作只保留一次（重放与实时共用）。 */
function withSwarmAction(swarm: EphemeralSwarmView, action: EphemeralSwarmAction): EphemeralSwarmView {
  const actions = swarm.actions ?? [];
  if (actions.some((item) => item.id === action.id)) return swarm;
  return { ...swarm, actions: [...actions, action] };
}

function swarmEventTimestamp(ev: Record<string, unknown>): number {
  return typeof ev.timestamp === "number" ? ev.timestamp : Date.now();
}

/**
 * 按对话轮次裁剪协同视图：只保留本轮真正用到的临时 Agent / 任务板条目。
 * 本轮既没创建 Agent 也没发布任务时返回 undefined —— 新一轮对话不该残留上一轮的协同卡片。
 */
export function swarmForRound(swarm: EphemeralSwarmView | undefined, round: number): EphemeralSwarmView | undefined {
  if (!swarm) return undefined;
  const tasks = swarm.tasks.filter((t) => (t.round ?? 1) === round);
  // 上一轮创建的 Agent 若被本轮任务认领/派活，仍可能参与本轮，一并保留
  const involved = new Set<string>();
  for (const task of tasks) {
    if (task.publisherAgentId) involved.add(task.publisherAgentId);
    if (task.claimedByAgentId) involved.add(task.claimedByAgentId);
    if (task.assigneeAgentId) involved.add(task.assigneeAgentId);
  }
  const agents = swarm.agents.filter((a) => (a.round ?? 1) === round || involved.has(a.id));
  const actions = (swarm.actions ?? []).filter((action) => (action.round ?? 1) === round);
  if (agents.length === 0 && tasks.length === 0) return undefined;
  const destroyedHere = swarm.destroyed && (swarm.destroyedRound ?? 1) === round;
  return {
    ...swarm,
    agents,
    tasks,
    actions,
    destroyed: destroyedHere,
    destroyedCount: destroyedHere
      ? agents.filter((a) => a.status === "destroyed").length
      : swarm.destroyedCount
  };
}

/** 将单条 Daemon 事件归并进任务详情（回放与实时共用同一 reducer，按 seq 去重） */
export function applyTaskEvent(detail: TaskDetail, ev: Record<string, unknown>): TaskDetail {
  const seq = typeof ev.seq === "number" ? ev.seq : undefined;
  if (seq !== undefined && seq <= detail.lastSeq) return detail;

  const next: TaskDetail = {
    ...detail,
    items: detail.items.slice(),
    nodes: { ...detail.nodes },
    lastSeq: seq !== undefined ? seq : detail.lastSeq
  };

  const attemptId = typeof ev.attemptId === "string" ? ev.attemptId : undefined;
  const answerEvent = ev.type === "task.final_answer" || ev.type === "task.round_settled" || ev.type === "task.finished";
  const graphEvent = ev.type === "dag.plan_created" || ev.type === "dag.node_update";
  if ((answerEvent || graphEvent) && attemptId && next.activeAttemptId && attemptId !== next.activeAttemptId) return next;

  switch (ev.type) {
    case "dag.workflow_ready":
    case "dag.workflow_state":
    case "dag.node_revised":
      applyWorkflowEvent(next, ev);
      break;
    case "dag.plan_created": {
      const plan = ev.plan as DagExecutionPlan;
      const dispatchedAt = typeof ev.timestamp === "number" ? ev.timestamp : Date.now();
      next.items.push({ kind: "plan", plan });
      for (const n of plan.nodes) {
        next.nodes[n.id] = {
          nodeId: n.id,
          title: n.title,
          expertId: n.expertId,
          status: "pending",
          output: "",
          resultText: "",
          thinking: "",
          phases: [],
          instruction: n.instruction || "",
          planSource: ev.source === "agent" || ev.source === "direct" || ev.source === "fallback" ? ev.source : undefined,
          dependsOn: Array.isArray(n.dependsOn) ? [...n.dependsOn] : [],
          isVerificationStep: Boolean(n.isVerificationStep),
          dispatchedAt
        };
        next.items.push({ kind: "node", nodeId: n.id });
      }
      break;
    }
    case "dag.node_update": {
      const nodeId = String(ev.nodeId);
      const prev = next.nodes[nodeId];
      const failure = ev.failure as { summary?: unknown } | undefined;
      const recovery = ev.recovery as { kind: "repair" | "retest"; forNode: string; dependsOn: string[]; instruction?: string } | undefined;
      if (recovery?.kind === "retest" && next.nodes[recovery.forNode]) {
        next.nodes[recovery.forNode] = { ...next.nodes[recovery.forNode], recoveredBy: nodeId };
      }
      const chunkKind = typeof ev.chunkKind === "string" ? ev.chunkKind : undefined;
      const rawChunk = typeof ev.outputChunk === "string" ? ev.outputChunk : "";
      const outputChunk = chunkKind !== "text" && CONTEXT_BANNER_RE.test(rawChunk) ? "" : rawChunk;
      const thinkingChunk = typeof ev.thinkingChunk === "string" ? ev.thinkingChunk : "";
      const phase = typeof ev.phase === "string" ? ev.phase.trim() : "";
      const prevPhases = prev?.phases ?? [];
      const phases = phase && prevPhases[prevPhases.length - 1] !== phase
        ? [...prevPhases, phase]
        : prevPhases;
      const appendToResult =
        chunkKind === "text" ||
        (chunkKind === undefined && outputChunk.length > 0 && !STATUS_BANNER_LINE_RE.test(outputChunk.trim()));
      const nextStatus = ev.status as DagNodeStatus;
      const ts = typeof ev.timestamp === "number" ? ev.timestamp : Date.now();
      const toolCallId = typeof ev.toolCallId === "string" && ev.toolCallId ? ev.toolCallId : undefined;
      const toolStatus = ev.toolStatus === "completed" || ev.toolStatus === "failed" ? ev.toolStatus : undefined;
      let steps = appendNodeSteps(prev?.steps ?? [], {
        ts,
        thinkingChunk,
        phase,
        toolCallId,
        toolStatus,
        textChunk: appendToResult ? outputChunk : "",
        status: nextStatus
      });
      let resultText = (prev?.resultText ?? "") + (appendToResult ? outputChunk : "");
      const correction = ev.textCorrection as { removeChars?: number; text?: string } | undefined;
      if (correction && typeof correction.text === "string" && typeof correction.removeChars === "number" &&
          correction.removeChars > 0 && correction.removeChars <= resultText.length) {
        steps = correctStepText(steps, correction.removeChars, correction.text);
        resultText = resultText.slice(0, -correction.removeChars) + correction.text;
      }
      const modelRetry = ev.modelRetry as ModelRetryEvent | undefined;
      const startedAt = prev?.startedAt ?? (nextStatus === "running" ? ts : undefined);
      const completedAt =
        nextStatus === "completed" || nextStatus === "failed"
          ? (prev?.completedAt ?? ts)
          : prev?.completedAt;
      const node: NodeState = {
        ...prev,
        nodeId,
        title: typeof ev.title === "string" && ev.title ? ev.title : prev?.title ?? nodeId,
        expertId: String(ev.expertId ?? prev?.expertId ?? ""),
        status: nextStatus,
        output: (prev?.output ?? "") + outputChunk,
        resultText,
        modelRetry,
        contextCompacting: nextStatus === "running" && (typeof ev.contextCompacting === "boolean"
          ? ev.contextCompacting : Boolean(prev?.contextCompacting)),
        retryCount: (prev?.retryCount ?? 0) + (modelRetry ? 1 : 0),
        thinking: (prev?.thinking ?? "") + thinkingChunk,
        phases,
        failureSummary: typeof failure?.summary === "string" ? failure.summary : prev?.failureSummary,
        skipped: ev.skipped === true || prev?.skipped,
        skippedByUser: ev.skippedByUser === true || prev?.skippedByUser,
        autoSkipped: ev.autoSkipped === true || prev?.autoSkipped,
        instruction: prev?.instruction ?? recovery?.instruction,
        planSource: prev?.planSource ?? (recovery && next.nodes[recovery.forNode]?.planSource),
        dependsOn: Array.isArray(recovery?.dependsOn) ? recovery.dependsOn : prev?.dependsOn,
        repairOf: recovery?.kind === "repair" ? recovery.forNode : prev?.repairOf,
        isVerificationStep: recovery?.kind === "retest" || prev?.isVerificationStep,
        dispatchedAt: prev?.dispatchedAt,
        startedAt,
        completedAt,
        updatedAt: ts,
        steps
      };
      next.nodes[nodeId] = node;
      if (!prev) next.items.push({ kind: "node", nodeId });
      break;
    }
    case "ephemeral.agent_created": {
      const cur = next.swarm ?? { agents: [], tasks: [], destroyed: false, destroyedCount: 0 };
      const agentId = String(ev.agentId ?? "");
      const agentName = String(ev.name ?? agentId);
      const role = ev.role === "lead" ? "lead" : "worker";
      let swarm = cur;
      if (agentId && !cur.agents.some((a) => a.id === agentId)) {
        swarm = {
          ...cur,
          agents: [
            ...cur.agents,
            {
              id: agentId,
              collaboratorId: typeof ev.collaboratorId === "string" ? ev.collaboratorId : undefined,
              name: agentName,
              role,
              parentAgentId: String(ev.parentAgentId ?? ""),
              depth: Number(ev.depth ?? 1),
              capabilities: Array.isArray(ev.capabilities) ? ev.capabilities.map(String) : [],
              status: "idle",
              round: currentRound(next)
            }
          ]
        };
      }
      if (agentId) {
        swarm = withSwarmAction(swarm, {
          id: `agent_created:${agentId}`,
          kind: "agent_created",
          timestamp: swarmEventTimestamp(ev),
          round: currentRound(next),
          agentId,
          agentName,
          role
        });
      }
      next.swarm = swarm;
      break;
    }
    case "ephemeral.task_published": {
      const cur = next.swarm ?? { agents: [], tasks: [], destroyed: false, destroyedCount: 0 };
      const boardTaskId = String(ev.boardTaskId ?? "");
      const title = String(ev.title ?? boardTaskId);
      const publisherAgentId = String(ev.publisherAgentId ?? "");
      let swarm = cur;
      if (boardTaskId && !cur.tasks.some((t) => t.id === boardTaskId)) {
        swarm = {
          ...cur,
          tasks: [
            ...cur.tasks,
            {
              id: boardTaskId,
              title,
              publisherAgentId,
              assigneeAgentId: typeof ev.assigneeAgentId === "string" ? ev.assigneeAgentId : undefined,
              dependsOn: Array.isArray(ev.dependsOn) ? ev.dependsOn.map(String) : [],
              status: "open",
              progress: [],
              round: currentRound(next)
            }
          ]
        };
      }
      if (boardTaskId) {
        swarm = withSwarmAction(swarm, {
          id: `task_published:${boardTaskId}`,
          kind: "task_published",
          timestamp: swarmEventTimestamp(ev),
          round: currentRound(next),
          agentId: publisherAgentId,
          boardTaskId,
          title
        });
      }
      next.swarm = swarm;
      break;
    }
    case "ephemeral.task_claimed": {
      const cur = next.swarm;
      if (!cur) break;
      const boardTaskId = String(ev.boardTaskId ?? "");
      const agentId = String(ev.agentId ?? "");
      const agentName = String(ev.agentName ?? agentId);
      const existing = cur.tasks.find((t) => t.id === boardTaskId);
      // A claim is a one-way transition. A replay with a newer seq is not a restart.
      if (!existing || existing.status !== "open" || !agentId ||
        cur.agents.some(a => a.id === agentId && a.status === "destroyed")) break;
      const title = existing.title;
      let swarm: EphemeralSwarmView = {
        ...cur,
        agents: cur.agents.map((a) => (a.id === agentId ? { ...a, status: "busy" } : a)),
        tasks: cur.tasks.map((t) =>
          t.id === boardTaskId
            ? { ...t, status: "claimed", claimedByAgentId: agentId, claimedByName: agentName }
            : t
        )
      };
      if (boardTaskId) {
        swarm = withSwarmAction(swarm, {
          id: `task_claimed:${boardTaskId}`,
          kind: "task_claimed",
          timestamp: swarmEventTimestamp(ev),
          round: currentRound(next),
          agentId,
          agentName,
          boardTaskId,
          title
        });
      }
      next.swarm = swarm;
      break;
    }
    case "ephemeral.task_started":
    case "ephemeral.progress": {
      const cur = next.swarm;
      const boardTaskId = String(ev.boardTaskId ?? "");
      const task = cur?.tasks.find((t) => t.id === boardTaskId);
      if (!cur || !task || (task.status !== "claimed" && task.status !== "running")) break;
      const started = ev.type === "ephemeral.task_started";
      const timestamp = swarmEventTimestamp(ev);
      const entry: EphemeralProgressView = {
        phase: String(ev.phase ?? "进展"),
        summary: String(ev.summary ?? ""),
        percent: typeof ev.percent === "number" && Number.isFinite(ev.percent)
          ? Math.max(0, Math.min(100, ev.percent)) : undefined,
        timestamp
      };
      if (started && task.status === "running") break;
      const kind = started ? "task_started" : "task_progress";
      next.swarm = withSwarmAction({
        ...cur,
        tasks: cur.tasks.map((t) => t.id === boardTaskId ? {
          ...t,
          status: "running",
          progress: started ? t.progress : [...t.progress, entry]
        } : t)
      }, {
        id: started ? `task_started:${boardTaskId}` : `task_progress:${boardTaskId}:${seq ?? task.progress.length}`,
        kind, timestamp, round: task.round ?? currentRound(next),
        agentId: task.claimedByAgentId, agentName: task.claimedByName,
        boardTaskId, title: task.title,
        summary: started ? undefined : `${entry.phase}：${entry.summary}`
      });
      break;
    }
    case "ephemeral.task_finished": {
      const cur = next.swarm;
      if (!cur) break;
      const boardTaskId = String(ev.boardTaskId ?? "");
      const agentId = String(ev.agentId ?? "");
      const status = (ev.status === "completed" || ev.status === "failed" || ev.status === "cancelled")
        ? ev.status
        : "completed";
      const existing = cur.tasks.find((t) => t.id === boardTaskId);
      if (!existing || ["completed", "failed", "cancelled"].includes(existing.status)) break;
      const agentName = String(ev.agentName || existing.claimedByName || agentId);
      const title = existing.title;
      // A queued dependency may fail with an assignee but without a claim. It does
      // not release the unrelated job that the assignee is actually running.
      const claimant = existing.claimedByAgentId;
      const releaseAgent = claimant && agentId === claimant && !cur.tasks.some(t =>
        t.id !== boardTaskId && t.claimedByAgentId === claimant && (t.status === "claimed" || t.status === "running"));
      let swarm: EphemeralSwarmView = {
        ...cur,
        agents: releaseAgent
          ? cur.agents.map(a => a.id === claimant && a.status === "busy" ? { ...a, status: "idle" } : a)
          : cur.agents,
        tasks: cur.tasks.map((t) =>
          t.id === boardTaskId
            ? {
                ...t,
                status,
                outputSummary: typeof ev.outputSummary === "string" ? ev.outputSummary : t.outputSummary,
                error: typeof ev.error === "string" ? ev.error : t.error
              }
            : t
        )
      };
      if (boardTaskId) {
        swarm = withSwarmAction(swarm, {
          id: `task_finished:${boardTaskId}:${status}`,
          kind: "task_finished",
          timestamp: swarmEventTimestamp(ev),
          round: existing.round ?? currentRound(next),
          agentId: agentId || existing.claimedByAgentId,
          agentName,
          boardTaskId,
          title,
          status
        });
      }
      next.swarm = swarm;
      break;
    }
    case "ephemeral.agent_destroyed": {
      const cur = next.swarm;
      if (!cur) break;
      const agentId = String(ev.agentId ?? "");
      const existing = cur.agents.find((a) => a.id === agentId);
      const agentName = String(ev.name ?? existing?.name ?? agentId);
      let swarm: EphemeralSwarmView = {
        ...cur,
        agents: cur.agents.map((a) => (a.id === agentId ? { ...a, status: "destroyed" } : a))
      };
      if (agentId) {
        swarm = withSwarmAction(swarm, {
          id: `agent_destroyed:${agentId}`,
          kind: "agent_destroyed",
          timestamp: swarmEventTimestamp(ev),
          round: currentRound(next),
          agentId,
          agentName
        });
      }
      next.swarm = swarm;
      break;
    }
    case "ephemeral.swarm_destroyed": {
      const cur = next.swarm ?? { agents: [], tasks: [], destroyed: false, destroyedCount: 0 };
      next.swarm = {
        ...cur,
        agents: cur.agents.map((a) => ({ ...a, status: "destroyed" })),
        destroyed: true,
        destroyedCount: Number(ev.destroyedCount ?? cur.agents.length),
        destroyReason: typeof ev.reason === "string" ? ev.reason : undefined,
        destroyedRound: currentRound(next)
      };
      break;
    }
    case "pty.stdout": {
      const chunk = String(ev.chunk ?? "");
      // Concurrent commands interleave on the wire. Keep the first position
      // of each terminal, including when replaying a persisted transcript.
      const sandboxId = typeof ev.sandboxId === "string" && ev.sandboxId || undefined;
      let index = next.items.length - 1;
      if (sandboxId) {
        while (index >= 0) {
          const item = next.items[index];
          if (item.kind === "terminal" && item.sandboxId === sandboxId) break;
          index--;
        }
      }
      const item = next.items[index];
      if (item?.kind === "terminal" && item.sandboxId === sandboxId) {
        next.items[index] = { ...item, text: item.text + chunk };
      } else {
        next.items.push({ kind: "terminal", id: `term_${++terminalSeq}`, text: chunk,
          ...(sandboxId && { sandboxId }), ...(typeof ev.toolCallId === "string" && { toolCallId: ev.toolCallId }) });
      }
      break;
    }
    case "approval.required": {
      // The pending approval list owns the live input. The timeline outlives
      // that decision and must not retain key combinations or typed text.
      const computerReview = ev.desktopOnly === true && String(ev.actionType).startsWith("computer.");
      next.items.push({
        kind: "approval",
        approval: {
          approvalId: String(ev.approvalId),
          taskId: String(ev.taskId),
          riskLevel: ev.riskLevel as ApprovalItem["riskLevel"],
          actionType: String(ev.actionType),
          summary: String(ev.summary ?? ""),
          payload: computerReview ? {} : (ev.payload ?? {}) as ApprovalItem["payload"]
        }
      });
      break;
    }
    case "approval.expired":
    case "plan.review_expired": {
      // Plan review and its approval card share one id. Expiry is not a rejection.
      next.items = next.items.map(item =>
        item.kind === "approval" && !item.resolved && item.approval.approvalId === ev.approvalId
          ? { ...item, expired: true } : item);
      break;
    }
    case "approval.review_started": {
      if (typeof ev.approvalId !== "string" || typeof ev.reviewedPath !== "string" ||
          !Number.isSafeInteger(ev.round) || next.items.some(it => it.kind === "guardian-review" && it.approvalId === ev.approvalId)) break;
      next.items.push({ kind: "guardian-review", approvalId: ev.approvalId, path: ev.reviewedPath,
        round: Number(ev.round), status: next.finished ? "aborted" : "inProgress" });
      break;
    }
    case "plan.review_resolved":
    case "approval.resolved": {
      if (ev.reviewer === "codex-guardian" && typeof ev.approvalId === "string" &&
          typeof ev.reviewedPath === "string" && Number.isSafeInteger(ev.round) &&
          (ev.reviewStatus === "approved" || ev.reviewStatus === "denied" ||
           ev.reviewStatus === "timedOut" || ev.reviewStatus === "aborted")) {
        const review: Extract<TimelineItem, { kind: "guardian-review" }> = { kind: "guardian-review", approvalId: ev.approvalId, path: ev.reviewedPath,
          round: Number(ev.round), status: ev.reviewStatus };
        const slot = next.items.findIndex(it => it.kind === "guardian-review" && it.approvalId === ev.approvalId);
        if (slot < 0) next.items.push(review);
        else {
          const prior = next.items[slot];
          if (prior.kind === "guardian-review" && prior.status === "inProgress") next.items[slot] = review;
        }
        break;
      }
      const idx = next.items.findIndex(
        (it) => it.kind === "approval" && it.approval.approvalId === ev.approvalId
      );
      if (idx < 0 && (ev.reviewer === "local-rules" || ev.reviewer === "codex-guardian") && typeof ev.approved === "boolean" &&
          typeof ev.approvalId === "string" && typeof ev.reviewedPath === "string") {
        next.items.push({ kind: "approval", resolved: true, approved: ev.approved, reviewer: ev.reviewer, approval: {
          approvalId: ev.approvalId, taskId: String(ev.taskId), actionType: "fs.writeFile",
          summary: ev.reviewedPath, payload: {}
        } });
      }
      if (idx >= 0) {
        const item = next.items[idx] as Extract<TimelineItem, { kind: "approval" }>;
        if (item.expired) break;
        if (ev.resolvedBy === "policy:terminal-profile-changed") {
          next.items[idx] = { ...item, expired: true };
          break;
        }
        next.items[idx] = {
          ...item,
          resolved: true,
          approved: Boolean(ev.approved),
          ...(typeof ev.feedback === "string" ? { feedback: ev.feedback } : {})
        };
      }
      break;
    }
    case "job.started": {
      next.items.push({
        kind: "job",
        jobId: String(ev.jobId),
        command: String(ev.command ?? ""),
        status: "running",
        exitCode: null
      });
      break;
    }
    case "job.finished": {
      const idx = next.items.findIndex((it) => it.kind === "job" && it.jobId === ev.jobId);
      if (idx >= 0) {
        const item = next.items[idx] as Extract<TimelineItem, { kind: "job" }>;
        next.items[idx] = { ...item, status: String(ev.status), exitCode: (ev.exitCode as number | null) ?? null };
      }
      break;
    }
    case "task.round_recalled":
    case "task.turn_edited":
      next.workflowLog = next.workflowLog?.filter(entry => entry.round < Number(ev.round ?? 1));
      next.input = undefined;
      next.editableWorkflow = undefined;
      next.activeAttemptId = undefined;
      next.finalAnswers = dropFromRound(next.finalAnswers, ev.round);
      next.roundFollowUps = dropFromRound(next.roundFollowUps, ev.round);
      break;
    case "task.final_answer": {
      if (next.finished) break;
      const round = typeof ev.round === "number" && ev.round > 0 ? ev.round : currentRound(next);
      if (round < currentRound(next)) break;
      const proposed = proposeRoundAnswer(next.finalAnswers?.[round], round, ev);
      if (proposed) next.finalAnswers = { ...next.finalAnswers, [round]: proposed };
      const followUp = parseTurnFollowUp(ev.followUp);
      if (followUp) next.roundFollowUps = { ...next.roundFollowUps, [round]: followUp };
      break;
    }
    case "task.round_settled": {
      const round = typeof ev.round === "number" && ev.round > 0 ? ev.round : currentRound(next);
      next.finalAnswers = settleRoundAnswer(next.finalAnswers, round, turnEndStatus(ev.status), ev, attemptId);
      const followUp = parseTurnFollowUp(ev.followUp);
      if (followUp) next.roundFollowUps = { ...next.roundFollowUps, [round]: followUp };
      next.activeAttemptId = undefined;
      next.editableWorkflow = undefined;
      break;
    }
    case "task.started":
      next.activeAttemptId = attemptId;
      next.editableWorkflow = undefined;
      next.workflowRound = undefined;
      next.input = undefined;
      next.finished = undefined;
      break;
    case "task.follow_up": {
      next.activeAttemptId = undefined;
      next.editableWorkflow = undefined;
      next.input = undefined;
      next.computerRound = Number(ev.round ?? currentRound(next) + 1);
      next.items.push({
        kind: "follow_up",
        prompt: String(ev.prompt ?? ""),
        round: next.computerRound,
        attachmentIds: Array.isArray(ev.attachmentIds) ? ev.attachmentIds.map(String) : undefined
      });
      next.finished = undefined;
      break;
    }
    case "task.artifact_created": {
      const artifact = ev.artifact as AttachmentDisplay | undefined;
      if (artifact && typeof artifact.id === "string" && typeof artifact.name === "string" && artifact.id && artifact.name) {
        next.items.push({ kind: "artifact", artifact, round: typeof ev.round === "number" ? ev.round : undefined });
      }
      break;
    }
    case "task.vision_analyzed": {
      next.items.push({
        kind: "vision",
        summary: String(ev.summary ?? ""),
        attachmentIds: Array.isArray(ev.attachmentIds) ? ev.attachmentIds.map(String) : []
      });
      break;
    }
    case "worktree.created": {
      next.worktree = {
        branch: String(ev.branch ?? ""),
        worktreePath: String(ev.worktreePath ?? ""),
        baseRef: String(ev.baseRef ?? ""),
        state: "active"
      };
      next.items.push({
        kind: "worktree",
        action: "created",
        branch: String(ev.branch ?? ""),
        worktreePath: String(ev.worktreePath ?? ""),
        baseRef: String(ev.baseRef ?? "")
      });
      break;
    }
    case "worktree.committed": {
      if (next.worktree) {
        next.worktree = {
          ...next.worktree,
          changedFiles: Number(ev.changedFiles ?? 0),
          hasChanges: Boolean(ev.hasChanges)
        };
      }
      next.items.push({
        kind: "worktree",
        action: "committed",
        branch: String(ev.branch ?? ""),
        changedFiles: Number(ev.changedFiles ?? 0),
        hasChanges: Boolean(ev.hasChanges)
      });
      break;
    }
    case "worktree.applied": {
      if (next.worktree) next.worktree = { ...next.worktree, state: "applied" };
      next.items.push({
        kind: "worktree",
        action: "applied",
        branch: String(ev.branch ?? ""),
        changedFiles: Number(ev.changedFiles ?? 0)
      });
      break;
    }
    case "worktree.discarded": {
      if (next.worktree) next.worktree = { ...next.worktree, state: "discarded" };
      next.items.push({ kind: "worktree", action: "discarded", branch: String(ev.branch ?? "") });
      break;
    }
    case "computer.action": {
      // 与对话分轮一致；重连和历史回放也不把上轮截图带入新一轮。
      const round = next.computerRound ?? 1;
      next.computerActions = mergeComputerAction(next.computerActions ?? [], ev, round, Boolean(next.finished));
      break;
    }
    case "task.finished": {
      next.items = next.items.map(item => item.kind === "guardian-review" && item.status === "inProgress"
        ? { ...item, status: "aborted" as const } : item);
      const status = turnEndStatus(ev.status);
      const ts = typeof ev.timestamp === "number" ? ev.timestamp : Date.now();
      next.finished = status;
      next.activeAttemptId = undefined;
      next.editableWorkflow = undefined;
      const round = typeof ev.round === "number" && ev.round > 0 ? ev.round : currentRound(next);
      const checkpoint = ev.checkpoint && typeof ev.checkpoint === "object" ? ev.checkpoint as Record<string, unknown> : undefined;
      const parsedFiles = FileDeliverySchema.safeParse(ev.files ?? checkpoint?.files);
      const files = parsedFiles.success ? parsedFiles.data : undefined;
      next.finalAnswers = settleRoundAnswer(next.finalAnswers, round, status, ev, attemptId, files);
      const terminalFollowUp = parseTurnFollowUp(ev.followUp);
      if (terminalFollowUp && (status === "completed" || status === "failed")) {
        next.roundFollowUps = { ...next.roundFollowUps, [round]: terminalFollowUp };
      } else if (status !== "completed" && next.roundFollowUps?.[round]) {
        next.roundFollowUps = { ...next.roundFollowUps };
        delete next.roundFollowUps[round];
      }
      // Older recordings may have a terminal event without individual expiry events.
      // Git plans outlive the planning turn and have their own expiry and resolution.
      next.items = next.items.map(item => item.kind === "approval" && !item.resolved && !item.expired && !isStandaloneGitApproval(item.approval)
        ? { ...item, expired: true } : item);
      const parsed = status === "waiting_input" ? TaskInputSchema.safeParse(ev.input) : null;
      next.input = parsed?.success && (!next.computerRound || next.computerRound === parsed.data.round)
        ? parsed.data : undefined;
      const legacyDraft = !files && status === "failed" && checkpoint?.delivery === "draft" &&
        checkpoint.possibleChanges && !checkpoint.appliedFileWrites;
      const receiptSummary = legacyDraft && typeof ev.receiptSummary === "string"
        ? ev.receiptSummary.replace("请检查未提交的改动", "历史回执未核实是否存在文件改动")
        : ev.receiptSummary;
      next.items.push({ kind: "finished", status, ...(files && { files }),
        ...(status === "failed" && ev.finalAnswerKind === "failure_report" &&
          typeof ev.finalAnswer === "string" && ev.finalAnswer.trim() && { failureReport: true as const }),
        ...(typeof ev.error === "string" && { error: ev.error }),
        ...(typeof receiptSummary === "string" && { receiptSummary }) });
      // 任务进入终态时，收敛所有尚未落盘终态的运行中节点，避免右侧编程视图永久停留在「执行中」
      const settledStatus: DagNodeStatus = status === "completed" || status === "waiting_input" ? "completed" : "failed";
      for (const [id, node] of Object.entries(next.nodes)) {
        if (node.status === "running" || node.status === "waiting_approval") {
          next.nodes[id] = {
            ...node,
            status: settledStatus,
            contextCompacting: false,
            modelRetry: undefined,
            completedAt: node.completedAt ?? ts,
            updatedAt: ts,
            steps: closeOpenSteps(node.steps ?? [], ts, settledStatus !== "completed")
          };
        }
      }
      break;
    }
    default:
      return detail;
  }
  return next;
}

/** 相对时间：刚刚 / 5m / 3h / 2d / 11/30 */
export function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function baseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** 引擎提议的文件改动（fs.writeFile 审批）：编辑器内联审阅用 */
export interface FileProposal {
  approvalId: string;
  taskId: string;
  /** 任务工作区根（绝对路径） */
  root: string;
  /** 相对工作区路径，用于展示 */
  relPath: string;
  /** 已与工作区根拼接的绝对路径，编辑器据此读写 */
  filePath: string;
  summary: string;
  unifiedDiff: string;
  createdAt?: number;
}

/** POSIX / Windows 双兼容路径拼接 */
export function joinPath(dir: string, name: string): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  return `${dir.replace(/[/\\]+$/, "")}${sep}${name.replace(/^[/\\]+/, "")}`;
}

/** 绝对路径判定（POSIX / 盘符 / UNC 均视为绝对） */
export function isAbsolutePath(path: string): boolean {
  return /^([A-Za-z]:[\\/]|[\\/])/.test(path);
}

export type { ExpertConfig, LogicalModel };

/** 大数字缩写：1286400 → 128.6万 / 412300 → 41.2万 / 980 → 980 */
export function formatCount(n: number): string {
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(1)}亿`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)}万`;
  return String(Math.round(n));
}

export type {
  ProjectInfo,
  AttachmentInfo,
  PluginInfo,
  ChatSessionInfo,
  ChatMessageView,
  MemoryEntry,
  BotInfo,
  BotAutomation,
  BotRun,
  BotFileView,
  BotWebhookStatus,
  BotWebhookSecret,
  BotEventFilterRule,
  GroupInfo,
  GroupThreadInfo,
  GroupMessageView,
  GroupMemberStatus,
  GroupMemberState,
  GroupBoardTaskView,
  GroupBoardTaskStatus,
  GroupBoardTaskProgress,
  DecisionGateOption,
  DecisionGateStatus,
  DecisionGateView,
  WorkerInfo,
  WorkerState,
  WorkerInstruction,
  WorkerTranscriptItem,
  WorkerReadResult,
  WorkerWaitResult,
  WorkerAuditEntry,
  MailboxMessage,
  RunInfo,
  RunStatus,
  RunTaskInfo,
  RunTaskStatus,
  RunDetail,
  FsEntry,
  FsReadResult,
  AccountOverview
} from "@myagent/protocol-sdk";
