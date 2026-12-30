import type { DaemonEvent } from "../lib/types";

/** 单个节点在时间线中最多保留的输出字符数（按 JS 字符串长度计）。 */
export const MAX_NODE_OUTPUT_CHARS = 64_000;

export type TimelineReviewStatus = "pending" | "approved" | "rejected" | "expired";

/** DAG 计划的移动端结构；保留协议中的额外字段。 */
export interface TimelinePlanNode {
  id: string;
  title?: string;
  expertId?: string;
  [key: string]: unknown;
}

export interface TimelinePlan {
  goalSummary?: string;
  nodes?: TimelinePlanNode[];
  [key: string]: unknown;
}

export interface TimelineNode {
  id: string;
  title: string;
  expertId: string;
  status: string;
  output: string;
  /** 模型正式输出正文（不含系统状态横幅；用于任务完成后的最终结果展示） */
  resultText: string;
  /** 模型思考过程（reasoning 流） */
  thinking: string;
  /** 阶段性进展记录（工具调用等实时汇报） */
  phases: string[];
  lastSeq: number;
  round: number;
  truncated: boolean;
}

export interface TimelineTurnGroup {
  key: string;
  round: number;
  prompt: string;
  items: TimelineItem[];
}

const SYSTEM_NODE_RE = /^(?:r\d+_)?(?:planner|summary|orchestrator(?:-.*)?)$/;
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
    .filter((line) => !STATUS_BANNER_LINE_RE.test(line))
    .join("\n")
    .trim();
}

/** 获取节点的纯净正文输出（优先新字段 resultText，兼容历史任务回放） */
export function getNodeResultText(node: TimelineNode): string {
  const direct = node.resultText.trim();
  if (direct) return direct;
  return stripStatusBanners(node.output);
}

/** 读取本轮由 daemon 收口的唯一最终答案（无则返回空串，由调用方回退到旧节点提取） */
export function getFinalAnswer(state: TaskTimelineState | undefined, round: number): string {
  return state?.finalAnswers?.[round]?.text.trim() ?? "";
}

/** 按首轮 + 每次 follow_up 将时间线切分为多轮对话回合 */
export function groupTimelineTurns(initialPrompt: string, items: TimelineItem[]): TimelineTurnGroup[] {
  const turns: TimelineTurnGroup[] = [{ key: "round_1", round: 1, prompt: initialPrompt, items: [] }];
  let current = turns[0];
  let roundIdx = 1;
  for (const item of items) {
    if (item.kind === "follow_up") {
      roundIdx += 1;
      const round = item.round || roundIdx;
      current = {
        key: `round_${round}_${turns.length}`,
        round,
        prompt: item.prompt,
        items: []
      };
      turns.push(current);
    } else {
      current.items.push(item);
    }
  }
  return turns;
}

/**
 * 本轮是否已经结束：只有 running / queued 才算未结束。
 * 远程查看与云端历史里可能出现 interrupted 等非常规终态，若用白名单判断，
 * 这些任务会一直把「思考与执行过程」展开、并且拿不到 Markdown 最终回答。
 */
export function isTurnFinished(status: string | undefined): boolean {
  return status !== "running" && status !== "queued";
}

/** 本轮状态的展示归一化：interrupted 等中断态按失败终态展示，其余原样返回 */
export function normalizeTurnStatus(status: string | undefined): string {
  if (!status) return "completed";
  return status === "interrupted" ? "failed" : status;
}

/** 提取本轮最终交付结果文本（过滤系统调度横幅，保留业务专家干净产出） */
export function extractTurnResult(workNodes: TimelineNode[]): {
  sections: Array<{ title: string; content: string }>;
  plain: string;
} {
  const sections: Array<{ title: string; content: string }> = [];
  for (const node of workNodes) {
    const clean = getNodeResultText(node).replace(/\[VERIFY_(?:PASSED|FAILED)\]/g, "").trim();
    if (!clean) continue;
    sections.push({ title: node.title, content: clean });
  }
  if (sections.length === 0) return { sections: [], plain: "" };
  if (sections.length === 1) return { sections, plain: sections[0].content };
  return {
    sections,
    plain: sections.map((s) => `### ${s.title}\n\n${s.content}`).join("\n\n")
  };
}

/** 提取失败节点中的错误摘要，避免失败原因被折叠隐藏 */
export function extractTurnError(allNodes: TimelineNode[]): string {
  const failedNodes = allNodes.filter((n) => n.status === "failed");
  for (let i = failedNodes.length - 1; i >= 0; i -= 1) {
    const text = failedNodes[i].output.trim();
    if (!text) continue;
    const lines = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const errLine = lines.find((l) => /异常|失败|驳回|error/i.test(l)) ?? lines[lines.length - 1];
    if (errLine) return errLine.replace(/^[❌⚠️🛑⏸]\s*/, "");
  }
  return "";
}

export type TimelineItem =
  | {
      kind: "plan";
      key: string;
      plan: TimelinePlan;
      round: number;
      approvalId?: string;
      reviewStatus?: TimelineReviewStatus;
      feedback?: string;
      seq: number;
    }
  | { kind: "node"; key: string; nodeId: string; round: number }
  | { kind: "follow_up"; key: string; prompt: string; round: number; seq: number }
  | { kind: "queued"; key: string; prompt: string; seq: number; followUpId?: number }
  | {
      kind: "approval";
      key: string;
      approvalId: string;
      actionType: string;
      summary: string;
      payload: Record<string, unknown>;
      status: "pending" | "approved" | "rejected" | "expired";
      auto?: boolean;
      reason?: string;
      feedback?: string;
      seq: number;
    }
  | {
      kind: "job";
      key: string;
      jobId: string;
      command: string;
      status: string;
      exitCode: number | null;
      seq: number;
    }
  | {
      kind: "worktree";
      key: string;
      action: string;
      branch?: string;
      changedFiles?: number;
      diffStat?: string;
      seq: number;
    }
  | { kind: "vision"; key: string; summary: string; attachmentIds: string[]; seq: number }
  | { kind: "finished"; key: string; status: string; error?: string; receiptSummary?: string; seq: number }
  | {
      kind: "status";
      key: string;
      status: string;
      title?: string;
      round?: number;
      modelName?: string;
      seq: number;
    };

export interface TimelineFinalAnswer {
  round: number;
  text: string;
  status: string;
  sourceNodeId?: string;
}

export interface TaskTimelineState {
  items: TimelineItem[];
  /** 键为 `${round}:${nodeId}`，避免不同轮次的同名节点互相覆盖。 */
  nodes: Record<string, TimelineNode>;
  /** 按轮次保存 daemon 收口的唯一最终答案（task.final_answer / task.finished.finalAnswer）。 */
  finalAnswers?: Record<number, TimelineFinalAnswer>;
  lastSeq: number;
  loaded: boolean;
  finished?: string;
  planPending: boolean;
  /** 已见到的审批 ID（含计划审批），按首次出现顺序去重。 */
  approvalIds: string[];
}

type MutableTimelineState = TaskTimelineState & {
  items: TimelineItem[];
  nodes: Record<string, TimelineNode>;
  approvalIds: string[];
};

type WorktreeItem = Extract<TimelineItem, { kind: "worktree" }>;
type ApprovalItem = Extract<TimelineItem, { kind: "approval" }>;
type PlanItem = Extract<TimelineItem, { kind: "plan" }>;

interface OutputAccumulator {
  base: string;
  chunks: string[];
  truncated: boolean;
}

interface NodeStreamAccumulators {
  output: Map<string, OutputAccumulator>;
  resultText: Map<string, OutputAccumulator>;
  thinking: Map<string, OutputAccumulator>;
}

const HANDLED_TYPES = new Set([
  "dag.plan_created",
  "dag.node_update",
  "plan.review_required",
  "plan.review_resolved",
  "plan.review_expired",
  "approval.required",
  "approval.resolved",
  "approval.expired",
  "job.started",
  "job.finished",
  "task.final_answer",
  "task.round_settled",
  "task.finished",
  "task.follow_up",
  "task.round_recalled",
  "task.follow_up_queued",
  "task.vision_analyzed",
  "task.follow_ups_changed"
]);

export type TaskTimelineEvent = DaemonEvent & { seq?: number };

export function createEmptyTimeline(loaded = false): TaskTimelineState {
  return {
    items: [],
    nodes: {},
    lastSeq: 0,
    loaded,
    planPending: false,
    approvalIds: []
  };
}

/**
 * 按输入顺序归并事件。持久化事件的 seq 是高水位：重复或迟到的旧事件直接忽略。
 * 没有 seq 的实时事件仍会处理，并使用负数 seq 生成仅用于本地展示/键值的顺序。
 */
export function applyTaskEvents(
  state: TaskTimelineState,
  events: Array<TaskTimelineEvent>
): TaskTimelineState {
  let draft: MutableTimelineState | null = null;
  let lastSeq = state.lastSeq;
  const accumulators: NodeStreamAccumulators = {
    output: new Map(),
    resultText: new Map(),
    thinking: new Map()
  };

  const ensureDraft = (): MutableTimelineState => {
    if (!draft) {
      draft = {
        ...state,
        items: [...state.items],
        nodes: { ...state.nodes },
        ...(state.finalAnswers ? { finalAnswers: { ...state.finalAnswers } } : {}),
        approvalIds: [...state.approvalIds]
      };
    }
    return draft;
  };

  for (const event of events) {
    if (!event || typeof event !== "object" || typeof event.type !== "string") continue;

    const rawSeq = event.seq;
    const hasSeq = typeof rawSeq === "number" && Number.isFinite(rawSeq);
    const eventSeq = hasSeq ? rawSeq : undefined;

    if (hasSeq && rawSeq <= lastSeq) continue;

    // 未知事件仍可推进 seq 高水位，但不必为无 seq 的噪音事件复制状态。
    if (!hasSeq && !isHandledType(event.type)) continue;

    const current = ensureDraft();
    if (hasSeq) {
      lastSeq = rawSeq;
      current.lastSeq = rawSeq;
    }

    if (event.type === "task.round_recalled") {
      const first = readRound(event.round) ?? 1;
      // Keep the sequence watermark. A delayed completion must not restore an answer.
      let round = 1;
      current.items = current.items.filter(item => {
        if (item.kind === "worktree") return true;
        if ("round" in item && item.round) round = item.round;
        return round < first && item.kind !== "queued";
      });
      for (const [key, node] of Object.entries(current.nodes)) {
        if (node.round >= first) delete current.nodes[key];
      }
      for (const key of Object.keys(current.finalAnswers ?? {})) {
        if (Number(key) >= first) delete current.finalAnswers![Number(key)];
      }
      delete current.finished;
      current.planPending = false;
      current.approvalIds = current.items.flatMap(item => "approvalId" in item && item.approvalId ? [item.approvalId] : []);
      continue;
    }
    if (event.type === "task.follow_ups_changed" &&
        ["deleted", "shifted", "cleared", "failed"].includes(String(event.reason))) {
      current.items = current.items.filter(item => item.kind !== "queued" ||
        (event.followUpId != null && item.followUpId != null && item.followUpId !== event.followUpId));
      continue;
    }
    const localSeq = eventSeq ?? nextLocalSeq(current.items);
    applyEvent(current, event, localSeq, hasSeq, accumulators);
  }

  if (draft === null) return state;
  const result: MutableTimelineState = draft;

  for (const [nodeKey, accumulator] of accumulators.output) {
    const node = result.nodes[nodeKey];
    if (!node) continue;
    const merged = mergeOutput(accumulator.base, accumulator.chunks, accumulator.truncated);
    node.output = merged.output;
    node.truncated = merged.truncated;
  }

  for (const [nodeKey, accumulator] of accumulators.resultText) {
    const node = result.nodes[nodeKey];
    if (!node) continue;
    const merged = mergeOutput(accumulator.base, accumulator.chunks, accumulator.truncated);
    node.resultText = merged.output;
  }

  for (const [nodeKey, accumulator] of accumulators.thinking) {
    const node = result.nodes[nodeKey];
    if (!node) continue;
    const merged = mergeOutput(accumulator.base, accumulator.chunks, accumulator.truncated);
    node.thinking = merged.output;
  }

  return result;
}

export function applyTaskEvent(
  state: TaskTimelineState,
  event: TaskTimelineEvent
): TaskTimelineState {
  return applyTaskEvents(state, [event]);
}

function isHandledType(type: string): boolean {
  return HANDLED_TYPES.has(type) || type.startsWith("worktree.");
}

function applyEvent(
  state: MutableTimelineState,
  event: TaskTimelineEvent,
  seq: number,
  hasSeq: boolean,
  accumulators: NodeStreamAccumulators
): void {
  const type = event.type;

  if (type === "dag.plan_created") {
    const plan = asPlan(event.plan);
    const round = readRound(event.round) ?? inferPlanRound(plan) ?? 1;
    upsertPlan(state, plan, round, seq, hasSeq);
    return;
  }

  if (type === "dag.node_update") {
    applyNodeUpdate(state, event, seq, hasSeq, accumulators);
    return;
  }

  if (type === "plan.review_required") {
    applyPlanReviewRequired(state, event, seq, hasSeq);
    return;
  }

  if (type === "plan.review_resolved") {
    applyPlanReviewResolved(state, event, seq, hasSeq);
    return;
  }

  if (type === "plan.review_expired") {
    // The daemon emits only one expiry event for the plan and its approval card.
    if (readString(event.approvalId)) applyApprovalExpired(state, { ...event, actionType: "plan.review" }, seq, hasSeq);
    return;
  }

  if (type === "approval.required") {
    applyApprovalRequired(state, event, seq, hasSeq);
    return;
  }

  if (type === "approval.resolved") {
    applyApprovalResolved(state, event, seq, hasSeq);
    return;
  }

  if (type === "approval.expired") {
    applyApprovalExpired(state, event, seq, hasSeq);
    return;
  }

  if (type === "job.started" || type === "job.finished") {
    applyJobEvent(state, event, seq, hasSeq, type === "job.finished");
    return;
  }

  if (type === "task.follow_up") {
    const round = readRound(event.round) ?? nextRound(state.items);
    state.items.push({
      kind: "follow_up",
      key: `follow_up:${round}:${seq}`,
      prompt: readString(event.prompt),
      round,
      seq
    });
    delete state.finished;
    return;
  }

  if (type === "task.follow_up_queued") {
    state.items.push({
      kind: "queued",
      key: `queued:${seq}`,
      ...(typeof event.followUpId === "number" ? { followUpId: event.followUpId } : {}),
      prompt: readString(event.prompt),
      seq
    });
    return;
  }

  if (type === "task.vision_analyzed") {
    state.items.push({
      kind: "vision",
      key: `vision:${seq}`,
      summary: readString(event.summary),
      attachmentIds: readStringArray(event.attachmentIds),
      seq
    });
    return;
  }

  if (type === "task.final_answer") {
    const round = readRound(event.round) ?? latestRound(state.items) ?? 1;
    const text = readString(event.finalAnswer).trim();
    const status = readString(event.status) || "completed";
    const sourceNodeId = readOptionalNonEmptyString(event.sourceNodeId);
    if (text) {
      state.finalAnswers = {
        ...(state.finalAnswers ?? {}),
        [round]: { round, text, status, ...(sourceNodeId ? { sourceNodeId } : {}) }
      };
    }
    return;
  }

  if (type === "task.finished" || type === "task.round_settled") {
    const status = readString(event.status) || "finished";
    const error = readOptionalNonEmptyString(event.error);
    const receiptSummary = readOptionalNonEmptyString(event.receiptSummary);
    const round = readRound(event.round) ?? latestRound(state.items) ?? 1;
    const terminalAnswer = readString(event.finalAnswer).trim();
    // A host failure report replaces earlier model text. A failed delivery
    // without a report cannot retain an unconfirmed completion claim.
    const report = status === "failed" && event.finalAnswerKind === "failure_report";
    if (status === "failed" && !report && (error || event.files) || report && !terminalAnswer) {
      if (state.finalAnswers) delete state.finalAnswers[round];
    } else if (terminalAnswer && (report || !state.finalAnswers?.[round])) {
      state.finalAnswers = {
        ...(state.finalAnswers ?? {}),
        [round]: { round, text: terminalAnswer, status }
      };
    }
    const key = `finished:${round}`;
    const index = state.items.findIndex((item) => item.kind === "finished" && item.key === key);
    if (index >= 0) {
      const item = state.items[index] as Extract<TimelineItem, { kind: "finished" }>;
      state.items[index] = {
        ...item,
        status,
        error,
        ...(receiptSummary && { receiptSummary }),
        seq: nextItemSeq(item.seq, seq, hasSeq)
      };
    } else {
      state.items.push({ kind: "finished", key, status, error, ...(receiptSummary && { receiptSummary }), seq });
    }
    if (type === "task.round_settled") return;
    state.finished = status;
    // 任务已到终局时不可能再处理人工决策；即使旧宿主漏发 expired，也不能保留可点击的“待批准”。
    expirePendingDecisions(state, "task-finished");
    return;
  }

  if (type.startsWith("worktree.")) {
    const item: WorktreeItem = {
      kind: "worktree",
      key: `worktree:${seq}`,
      action: type.slice("worktree.".length),
      seq
    };
    const branch = readOptionalString(event.branch);
    const changedFiles = readOptionalNumber(event.changedFiles);
    const diffStat = readOptionalString(event.diffStat);
    if (branch !== undefined) item.branch = branch;
    if (changedFiles !== undefined) item.changedFiles = changedFiles;
    if (diffStat !== undefined) item.diffStat = diffStat;
    state.items.push(item);
  }
}

function upsertPlan(
  state: MutableTimelineState,
  plan: TimelinePlan,
  round: number,
  seq: number,
  hasSeq: boolean
): number {
  const key = planKey(round);
  let index = state.items.findIndex((item) => item.kind === "plan" && item.key === key);

  if (index >= 0) {
    const previous = state.items[index] as PlanItem;
    state.items[index] = {
      ...previous,
      plan,
      seq: nextItemSeq(previous.seq, seq, hasSeq)
    };
  } else {
    index = state.items.length;
    state.items.push({ kind: "plan", key, plan, round, seq });
  }

  for (const rawNode of readPlanNodes(plan)) {
    const nodeId = readString(rawNode.id);
    if (!nodeId) continue;
    const nodeKey = nodeStorageKey(round, nodeId);
    const title = readOptionalString(rawNode.title) ?? nodeId;
    const expertId = readString(rawNode.expertId);
    const existing = state.nodes[nodeKey];

    if (!existing) {
      state.nodes[nodeKey] = {
        id: nodeId,
        title,
        expertId,
        status: readOptionalString(rawNode.status) ?? "pending",
        output: "",
        resultText: "",
        thinking: "",
        phases: [],
        lastSeq: seq,
        round,
        truncated: false
      };
    }

    const nodeItemKey = nodeTimelineKey(round, nodeId);
    const hasNodeItem = state.items.some(
      (item) => item.kind === "node" && item.key === nodeItemKey
    );
    if (!hasNodeItem) {
      state.items.push({ kind: "node", key: nodeItemKey, nodeId, round });
    }
  }

  return index;
}

function applyNodeUpdate(
  state: MutableTimelineState,
  event: TaskTimelineEvent,
  seq: number,
  hasSeq: boolean,
  accumulators: NodeStreamAccumulators
): void {
  const nodeId = readString(event.nodeId);
  if (!nodeId) return;

  const round = readRound(event.round) ?? inferNodeIdRound(nodeId) ?? 1;
  const storageKey = nodeStorageKey(round, nodeId);
  const previous = state.nodes[storageKey];
  const chunk = typeof event.outputChunk === "string" ? event.outputChunk : "";
  const chunkKind = typeof event.chunkKind === "string" ? event.chunkKind : undefined;
  const thinkingChunk = typeof event.thinkingChunk === "string" ? event.thinkingChunk : "";
  const phase = typeof event.phase === "string" ? event.phase.trim() : "";
  const prevPhases = previous?.phases ?? [];
  const phases = phase && prevPhases[prevPhases.length - 1] !== phase ? [...prevPhases, phase] : prevPhases;

  let node: TimelineNode;
  if (previous) {
    node = {
      ...previous,
      title: readOptionalNonEmptyString(event.title) ?? previous.title,
      expertId: readOptionalNonEmptyString(event.expertId) ?? previous.expertId,
      status: readOptionalNonEmptyString(event.status) ?? previous.status,
      phases,
      lastSeq: nextItemSeq(previous.lastSeq, seq, hasSeq)
    };
  } else {
    node = {
      id: nodeId,
      title: readOptionalNonEmptyString(event.title) ?? nodeId,
      expertId: readString(event.expertId),
      status: readOptionalNonEmptyString(event.status) ?? "pending",
      output: "",
      resultText: "",
      thinking: "",
      phases,
      lastSeq: seq,
      round,
      truncated: false
    };
    state.nodes[storageKey] = node;
  }

  state.nodes[storageKey] = node;

  const itemKey = nodeTimelineKey(round, nodeId);
  if (!state.items.some((item) => item.kind === "node" && item.key === itemKey)) {
    state.items.push({ kind: "node", key: itemKey, nodeId, round });
  }

  if (chunk.length > 0) {
    let outputAcc = accumulators.output.get(storageKey);
    if (!outputAcc) {
      outputAcc = { base: node.output, chunks: [], truncated: node.truncated };
      accumulators.output.set(storageKey, outputAcc);
    }
    outputAcc.chunks.push(chunk);

    const appendToResult =
      chunkKind === "text" || (chunkKind === undefined && !STATUS_BANNER_LINE_RE.test(chunk.trim()));
    if (appendToResult) {
      let resultAcc = accumulators.resultText.get(storageKey);
      if (!resultAcc) {
        resultAcc = { base: node.resultText, chunks: [], truncated: false };
        accumulators.resultText.set(storageKey, resultAcc);
      }
      resultAcc.chunks.push(chunk);
    }
  }

  if (thinkingChunk.length > 0) {
    let thinkingAcc = accumulators.thinking.get(storageKey);
    if (!thinkingAcc) {
      thinkingAcc = { base: node.thinking, chunks: [], truncated: false };
      accumulators.thinking.set(storageKey, thinkingAcc);
    }
    thinkingAcc.chunks.push(thinkingChunk);
  }
}

function applyPlanReviewRequired(
  state: MutableTimelineState,
  event: TaskTimelineEvent,
  seq: number,
  hasSeq: boolean
): void {
  const approvalId = readString(event.approvalId);
  const plan = asPlan(event.plan);
  const round =
    readRound(event.round) ?? inferPlanRound(plan) ?? latestRound(state.items) ?? 1;
  let index = findPlanIndex(state.items, round);

  if (index < 0) {
    index = upsertPlan(state, plan, round, seq, hasSeq);
  }

  const item = state.items[index] as PlanItem;
  const updated: PlanItem = {
    ...item,
    approvalId: approvalId || item.approvalId,
    reviewStatus: "pending",
    seq: nextItemSeq(item.seq, seq, hasSeq)
  };
  delete updated.feedback;
  state.items[index] = updated;

  rememberApprovalId(state, approvalId);
  state.planPending = hasPendingPlan(state.items);
}

function applyPlanReviewResolved(
  state: MutableTimelineState,
  event: TaskTimelineEvent,
  seq: number,
  hasSeq: boolean
): void {
  const approvalId = readString(event.approvalId);
  const round = readRound(event.round);
  const index = findPlanIndex(state.items, round, approvalId);

  if (index >= 0) {
    const item = state.items[index] as PlanItem;
    const feedback = readOptionalString(event.feedback);
    state.items[index] = {
      ...item,
      ...(approvalId && item.approvalId === undefined ? { approvalId } : {}),
      reviewStatus: event.approved === true ? "approved" : "rejected",
      ...(feedback !== undefined ? { feedback } : {}),
      seq: nextItemSeq(item.seq, seq, hasSeq)
    };
  }

  // 某些宿主会对同一审批同时发 plan.review_* 与 approval.*；同步既有卡片，避免残留待处理状态。
  resolveApprovalItem(state, approvalId, event.approved === true, seq, hasSeq, {
    feedback: readOptionalString(event.feedback)
  });
  rememberApprovalId(state, approvalId);
  state.planPending = hasPendingPlan(state.items);
}

function applyApprovalRequired(
  state: MutableTimelineState,
  event: TaskTimelineEvent,
  seq: number,
  hasSeq: boolean
): void {
  const approvalId = readString(event.approvalId);
  if (!approvalId) return;

  const key = approvalKey(approvalId);
  const index = state.items.findIndex(
    (item) => item.kind === "approval" && item.approvalId === approvalId
  );

  if (index >= 0) {
    const previous = state.items[index] as ApprovalItem;
    state.items[index] = {
      ...previous,
      actionType: readString(event.actionType) || previous.actionType,
      summary: readString(event.summary) || previous.summary,
      payload: readRecord(event.payload) ?? previous.payload,
      seq: nextItemSeq(previous.seq, seq, hasSeq)
    };
  } else {
    state.items.push({
      kind: "approval",
      key,
      approvalId,
      actionType: readString(event.actionType),
      summary: readString(event.summary),
      payload: readRecord(event.payload) ?? {},
      status: "pending",
      seq
    });
  }

  rememberApprovalId(state, approvalId);
}

function applyApprovalResolved(
  state: MutableTimelineState,
  event: TaskTimelineEvent,
  seq: number,
  hasSeq: boolean
): void {
  const approvalId = readString(event.approvalId);
  if (!approvalId) return;
  const approved = event.approved === true;
  const auto = typeof event.auto === "boolean" ? event.auto : undefined;
  const reason = readOptionalString(event.reason);
  const feedback = readOptionalString(event.feedback);

  const found = resolveApprovalItem(state, approvalId, approved, seq, hasSeq, {
    auto,
    reason,
    feedback,
    createIfMissing: true,
    event
  });
  if (!found) return;

  const planIndex = state.items.findIndex(
    (item) =>
      item.kind === "plan" &&
      item.approvalId === approvalId &&
      item.reviewStatus === "pending"
  );
  if (planIndex >= 0) {
    const plan = state.items[planIndex] as PlanItem;
    state.items[planIndex] = {
      ...plan,
      reviewStatus: approved ? "approved" : "rejected",
      ...(feedback !== undefined ? { feedback } : {}),
      seq: nextItemSeq(plan.seq, seq, hasSeq)
    };
  }

  rememberApprovalId(state, approvalId);
  state.planPending = hasPendingPlan(state.items);
}

function resolveApprovalItem(
  state: MutableTimelineState,
  approvalId: string,
  approved: boolean,
  seq: number,
  hasSeq: boolean,
  details: {
    auto?: boolean;
    reason?: string;
    feedback?: string;
    createIfMissing?: boolean;
    event?: TaskTimelineEvent;
  }
): boolean {
  if (!approvalId) return false;
  const index = state.items.findIndex(
    (item) => item.kind === "approval" && item.approvalId === approvalId
  );

  if (index < 0) {
    if (!details.createIfMissing || !details.event) return false;
    const event = details.event;
    state.items.push({
      kind: "approval",
      key: approvalKey(approvalId),
      approvalId,
      actionType: readString(event.actionType),
      summary: readString(event.summary),
      payload: readRecord(event.payload) ?? {},
      status: approved ? "approved" : "rejected",
      ...(details.auto !== undefined ? { auto: details.auto } : {}),
      ...(details.reason !== undefined ? { reason: details.reason } : {}),
      ...(details.feedback !== undefined ? { feedback: details.feedback } : {}),
      seq
    });
    return true;
  }

  const previous = state.items[index] as ApprovalItem;
  state.items[index] = {
    ...previous,
    status: approved ? "approved" : "rejected",
    ...(details.auto !== undefined ? { auto: details.auto } : {}),
    ...(details.reason !== undefined ? { reason: details.reason } : {}),
    ...(details.feedback !== undefined ? { feedback: details.feedback } : {}),
    seq: nextItemSeq(previous.seq, seq, hasSeq)
  };
  return true;
}

function applyApprovalExpired(
  state: MutableTimelineState,
  event: TaskTimelineEvent,
  seq: number,
  hasSeq: boolean
): void {
  const approvalId = readString(event.approvalId);
  if (!approvalId) {
    expirePendingDecisions(state, readOptionalString(event.reason) ?? "expired");
    return;
  }

  const approvalIndex = state.items.findIndex(
    (item) => item.kind === "approval" && item.approvalId === approvalId
  );
  if (approvalIndex >= 0) {
    const previous = state.items[approvalIndex] as ApprovalItem;
    if (previous.status === "pending") {
      state.items[approvalIndex] = {
        ...previous,
        status: "expired",
        reason: readOptionalString(event.reason) ?? previous.reason,
        seq: nextItemSeq(previous.seq, seq, hasSeq)
      };
    }
  } else if (readString(event.actionType) !== "plan.review") {
    state.items.push({
      kind: "approval",
      key: approvalKey(approvalId),
      approvalId,
      actionType: readString(event.actionType),
      summary: readString(event.summary),
      payload: readRecord(event.payload) ?? {},
      status: "expired",
      reason: readOptionalString(event.reason),
      seq
    });
  }

  const planIndex = findPlanIndex(state.items, readRound(event.round), approvalId);
  if (planIndex >= 0) {
    const plan = state.items[planIndex] as PlanItem;
    if (plan.reviewStatus === "pending") {
      state.items[planIndex] = {
        ...plan,
        reviewStatus: "expired",
        seq: nextItemSeq(plan.seq, seq, hasSeq)
      };
    }
  }

  rememberApprovalId(state, approvalId);
  state.planPending = hasPendingPlan(state.items);
}

/** 终态兜底：仅在仍为 pending 时降级，不能覆盖用户已经做出的允许/驳回。 */
function expirePendingDecisions(state: MutableTimelineState, reason: string): void {
  for (let index = 0; index < state.items.length; index += 1) {
    const item = state.items[index];
    if (item.kind === "plan" && item.reviewStatus === "pending") {
      state.items[index] = { ...item, reviewStatus: "expired" };
    } else if (item.kind === "approval" && item.status === "pending") {
      state.items[index] = { ...item, status: "expired", reason: item.reason ?? reason };
    }
  }
  state.planPending = false;
}

function applyJobEvent(
  state: MutableTimelineState,
  event: TaskTimelineEvent,
  seq: number,
  hasSeq: boolean,
  finished: boolean
): void {
  const jobId = readString(event.jobId);
  if (!jobId) return;
  const index = state.items.findIndex((item) => item.kind === "job" && item.jobId === jobId);
  const eventStatus = readOptionalNonEmptyString(event.status);
  const eventCommand = readOptionalString(event.command);
  const exitCode = readExitCode(event.exitCode);

  if (index >= 0) {
    const previous = state.items[index] as Extract<TimelineItem, { kind: "job" }>;
    state.items[index] = {
      ...previous,
      command: eventCommand ?? previous.command,
      status: eventStatus ?? (finished ? previous.status : "running"),
      exitCode:
        exitCode !== undefined
          ? exitCode
          : finished
            ? previous.exitCode
            : previous.exitCode,
      seq: nextItemSeq(previous.seq, seq, hasSeq)
    };
    return;
  }

  state.items.push({
    kind: "job",
    key: `job:${jobId}`,
    jobId,
    command: eventCommand ?? "",
    status: eventStatus ?? (finished ? "finished" : "running"),
    exitCode: exitCode ?? null,
    seq
  });
}

function findPlanIndex(
  items: TimelineItem[],
  round?: number,
  approvalId?: string
): number {
  if (approvalId) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item.kind === "plan" && item.approvalId === approvalId) return index;
    }
  }

  // 没有 required 回放时，resolved 可补关联尚未绑定审批的同轮计划；
  // 但不能用一个未知 approvalId 覆盖该轮另一张已绑定的计划。
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind !== "plan") continue;
    if (round !== undefined && item.round !== round) continue;
    if (approvalId && item.approvalId !== undefined) continue;
    return index;
  }
  return -1;
}

function hasPendingPlan(items: TimelineItem[]): boolean {
  return items.some((item) => item.kind === "plan" && item.reviewStatus === "pending");
}

function rememberApprovalId(state: MutableTimelineState, approvalId: string): void {
  if (approvalId && !state.approvalIds.includes(approvalId)) {
    state.approvalIds.push(approvalId);
  }
}

function nextLocalSeq(items: TimelineItem[]): number {
  let minimum = 0;
  for (const item of items) {
    if ("seq" in item && item.seq < minimum) minimum = item.seq;
  }
  return minimum - 1;
}

function nextItemSeq(previous: number, incoming: number, hasSeq: boolean): number {
  if (!hasSeq) return previous;
  return Math.max(previous, incoming);
}

function planKey(round: number): string {
  return `plan:${round}`;
}

function nodeStorageKey(round: number, nodeId: string): string {
  return `${round}:${nodeId}`;
}

function nodeTimelineKey(round: number, nodeId: string): string {
  return `node:${round}:${nodeId}`;
}

function approvalKey(approvalId: string): string {
  return `approval:${approvalId}`;
}

function inferNodeIdRound(nodeId: string): number | undefined {
  const match = /^r(\d+)_/.exec(nodeId);
  if (!match) return undefined;
  return readRound(match[1]);
}

function inferPlanRound(plan: TimelinePlan): number | undefined {
  let round: number | undefined;
  for (const node of readPlanNodes(plan)) {
    const inferred = inferNodeIdRound(readString(node.id));
    if (inferred !== undefined) round = Math.max(round ?? 0, inferred);
  }
  return round;
}

function latestRound(items: TimelineItem[]): number | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "follow_up" || item.kind === "plan" || item.kind === "node") {
      return item.round;
    }
    if (item.kind === "status" && item.round !== undefined) return item.round;
  }
  return undefined;
}

function nextRound(items: TimelineItem[]): number {
  const current = latestRound(items);
  return current === undefined ? 1 : current + 1;
}

function asPlan(value: unknown): TimelinePlan {
  if (!isRecord(value)) return { nodes: [] };
  return value as unknown as TimelinePlan;
}

function readPlanNodes(plan: TimelinePlan): Array<Record<string, unknown>> {
  const nodes = plan?.nodes;
  return Array.isArray(nodes) ? nodes.filter(isRecord) : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function readString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readOptionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readRound(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function readExitCode(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** 只拼接保留窗口内的分片，避免把整段历史输出先拼成一个大字符串再裁剪。 */
function mergeOutput(
  base: string,
  chunks: string[],
  wasTruncated: boolean
): { output: string; truncated: boolean } {
  let totalLength = base.length;
  for (const chunk of chunks) totalLength += chunk.length;

  const truncated = wasTruncated || totalLength > MAX_NODE_OUTPUT_CHARS;
  if (totalLength <= MAX_NODE_OUTPUT_CHARS) {
    return { output: base + chunks.join(""), truncated };
  }

  const segments: string[] = [];
  let remaining = MAX_NODE_OUTPUT_CHARS;

  for (let index = chunks.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const chunk = chunks[index];
    if (chunk.length === 0) continue;
    if (chunk.length >= remaining) {
      segments.push(chunk.slice(chunk.length - remaining));
      remaining = 0;
    } else {
      segments.push(chunk);
      remaining -= chunk.length;
    }
  }

  if (remaining > 0 && base.length > 0) {
    segments.push(base.slice(Math.max(0, base.length - remaining)));
  }

  segments.reverse();
  return { output: segments.join(""), truncated };
}
