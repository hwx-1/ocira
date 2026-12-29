/**
 * 网页端远程任务时间线归并器（与桌面端 TaskThread / 移动端 task-timeline 对齐）：
 * 支持 thinkingChunk、phase、resultText、多轮 follow_up 切分、审批与计划状态归并。
 */

export const MAX_NODE_OUTPUT_CHARS = 64_000;

export type TimelineReviewStatus = "pending" | "approved" | "rejected" | "expired";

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
  resultText: string;
  thinking: string;
  phases: string[];
  lastSeq: number;
  round: number;
  truncated: boolean;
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
  | { kind: "finished"; key: string; status: string; error?: string; receiptSummary?: string; seq: number };

export interface TimelineFinalAnswer {
  round: number;
  text: string;
  status: string;
  sourceNodeId?: string;
}

export interface TimelineNextStep {
  label: string;
  prompt: string;
  kind?: "continue" | "question" | "verify" | "explore";
  hint?: string;
}

export interface TimelineStageProgress {
  title: string;
  completed: string[];
  remaining?: string;
  paused?: boolean;
}

export interface TimelineTurnFollowUp {
  stage?: TimelineStageProgress;
  question?: string;
  nextSteps: TimelineNextStep[];
}

export interface TimelineTaskInputQuestion {
  id?: string;
  question: string;
  recommendation?: string;
  options?: string[];
}

export interface TimelineTaskInputSection {
  nodeId: string;
  summary?: string;
  completed?: string[];
  remaining?: string;
  questions: TimelineTaskInputQuestion[];
}

export interface TimelineTaskInput {
  requestId: string;
  round: number;
  sections: TimelineTaskInputSection[];
}

export interface TaskTimelineState {
  items: TimelineItem[];
  nodes: Record<string, TimelineNode>;
  finalAnswers?: Record<number, TimelineFinalAnswer>;
  followUps?: Record<number, TimelineTurnFollowUp>;
  input?: TimelineTaskInput;
  lastSeq: number;
  loaded: boolean;
  finished?: string;
  planPending: boolean;
}

export interface TimelineTurnGroup {
  key: string;
  round: number;
  prompt: string;
  items: TimelineItem[];
}

export type RemoteDaemonEvent = Record<string, unknown> & {
  type?: string;
  seq?: number;
};

const SYSTEM_NODE_RE = /^(?:r\d+_)?(?:planner|summary|orchestrator(?:-.*)?)$/;
const STATUS_BANNER_LINE_RE =
  /^\s*(?:🧠\s*\[主控强模型\]|📋\s*\[计划生成完毕\]|🧭\s*\[路由纠正\]|▶\s*\[启动节点\s|✅\s*\[节点完成\s|🏁\s*\[DAG 编排流水线|⚠️\s*(?:\[验证未通过\]|前置依赖节点执行失败)|⏹\s*(?:\[节点已取消\s|\[任务已取消\]|任务已取消)|❌\s*(?:\[节点执行异常\s|\[编排器异常\]|\[本轮全部节点失败\])|🔄\s*\[触发自动修复闭环\]|🛑\s*(?:\[自愈终止\]|\[无法自动修复\])|⏸\s*\[计划已驳回).*$/;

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

export function isSystemNodeId(nodeId: string): boolean {
  return SYSTEM_NODE_RE.test(nodeId);
}

export function stripStatusBanners(raw: string): string {
  return raw
    .split("\n")
    .filter((line) => !STATUS_BANNER_LINE_RE.test(line))
    .join("\n")
    .trim();
}

export function getNodeResultText(node: TimelineNode): string {
  const direct = node.resultText.trim();
  if (direct) return direct;
  return stripStatusBanners(node.output);
}

/** 读取本轮由 daemon 收口的唯一最终答案（无则返回空串，由调用方回退到旧节点提取） */
export function getFinalAnswer(state: TaskTimelineState | undefined, round: number): string {
  return state?.finalAnswers?.[round]?.text.trim() ?? "";
}

/** 读取本轮由 daemon 下发的阶段完成摘要与下一步问题提示。 */
export function getTurnFollowUp(state: TaskTimelineState | undefined, round: number): TimelineTurnFollowUp | undefined {
  return state?.followUps?.[round];
}

function parseTimelineFollowUp(raw: unknown): TimelineTurnFollowUp | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.nextSteps)) return undefined;
  const nextSteps: TimelineNextStep[] = [];
  for (const item of obj.nextSteps) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    const prompt = typeof rec.prompt === "string" ? rec.prompt.trim() : "";
    if (!label || !prompt) continue;
    const kind = rec.kind === "continue" || rec.kind === "question" || rec.kind === "verify" || rec.kind === "explore"
      ? rec.kind
      : undefined;
    const hint = typeof rec.hint === "string" && rec.hint.trim() ? rec.hint.trim() : undefined;
    nextSteps.push({ label, prompt, ...(kind ? { kind } : {}), ...(hint ? { hint } : {}) });
    if (nextSteps.length >= 4) break;
  }
  if (nextSteps.length === 0) return undefined;
  let stage: TimelineStageProgress | undefined;
  if (obj.stage && typeof obj.stage === "object") {
    const rec = obj.stage as Record<string, unknown>;
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const completed = Array.isArray(rec.completed)
      ? rec.completed.filter((v): v is string => typeof v === "string" && Boolean(v.trim())).map((v) => v.trim())
      : [];
    const remaining = typeof rec.remaining === "string" && rec.remaining.trim() ? rec.remaining.trim() : undefined;
    const paused = typeof rec.paused === "boolean" ? rec.paused : undefined;
    if (title) stage = { title, completed, ...(remaining ? { remaining } : {}), ...(paused !== undefined ? { paused } : {}) };
  }
  const question = typeof obj.question === "string" && obj.question.trim() ? obj.question.trim() : undefined;
  return { ...(stage ? { stage } : {}), ...(question ? { question } : {}), nextSteps };
}

function parseTimelineInput(raw: unknown): TimelineTaskInput | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const requestId = typeof obj.requestId === "string" ? obj.requestId.trim() : "";
  const round = typeof obj.round === "number" && obj.round > 0 ? obj.round : 0;
  if (!requestId || !round || !Array.isArray(obj.sections)) return undefined;
  const sections: TimelineTaskInputSection[] = [];
  for (const sec of obj.sections) {
    if (!sec || typeof sec !== "object") continue;
    const rec = sec as Record<string, unknown>;
    const nodeId = typeof rec.nodeId === "string" ? rec.nodeId.trim() : "";
    if (!nodeId || !Array.isArray(rec.questions)) continue;
    const questions: TimelineTaskInputQuestion[] = [];
    for (const q of rec.questions) {
      if (!q || typeof q !== "object") continue;
      const qr = q as Record<string, unknown>;
      const question = typeof qr.question === "string" ? qr.question.trim() : "";
      if (!question) continue;
      const id = typeof qr.id === "string" && qr.id.trim() ? qr.id.trim() : undefined;
      const recommendation = typeof qr.recommendation === "string" && qr.recommendation.trim() ? qr.recommendation.trim() : undefined;
      const options = Array.isArray(qr.options)
        ? qr.options.filter((v): v is string => typeof v === "string" && Boolean(v.trim())).map((v) => v.trim())
        : undefined;
      questions.push({ ...(id ? { id } : {}), question, ...(recommendation ? { recommendation } : {}), ...(options?.length ? { options } : {}) });
    }
    if (questions.length === 0) continue;
    const summary = typeof rec.summary === "string" && rec.summary.trim() ? rec.summary.trim() : undefined;
    const completed = Array.isArray(rec.completed)
      ? rec.completed.filter((v): v is string => typeof v === "string" && Boolean(v.trim())).map((v) => v.trim())
      : undefined;
    const remaining = typeof rec.remaining === "string" && rec.remaining.trim() ? rec.remaining.trim() : undefined;
    sections.push({
      nodeId,
      ...(summary ? { summary } : {}),
      ...(completed?.length ? { completed } : {}),
      ...(remaining ? { remaining } : {}),
      questions
    });
  }
  return sections.length > 0 ? { requestId, round, sections } : undefined;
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

export function createEmptyTimeline(loaded = false): TaskTimelineState {
  return {
    items: [],
    nodes: {},
    lastSeq: 0,
    loaded,
    planPending: false
  };
}

function trimTail(value: string): { text: string; truncated: boolean } {
  if (value.length <= MAX_NODE_OUTPUT_CHARS) return { text: value, truncated: false };
  return { text: value.slice(-MAX_NODE_OUTPUT_CHARS), truncated: true };
}

function readString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function readRound(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function inferNodeIdRound(nodeId: string): number | undefined {
  const m = /^r(\d+)_/.exec(nodeId);
  return m ? readRound(m[1]) : undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function latestRound(items: TimelineItem[]): number | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i];
    if (it.kind === "follow_up" || it.kind === "plan" || it.kind === "node") return it.round;
  }
  return undefined;
}

function nextLocalSeq(items: TimelineItem[]): number {
  let min = 0;
  for (const it of items) {
    if ("seq" in it && it.seq < min) min = it.seq;
  }
  return min - 1;
}

function findPlanIndex(items: TimelineItem[], round?: number, approvalId?: string): number {
  if (approvalId) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const it = items[i];
      if (it.kind === "plan" && it.approvalId === approvalId) return i;
    }
  }
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i];
    if (it.kind !== "plan") continue;
    if (round !== undefined && it.round !== round) continue;
    if (approvalId && it.approvalId !== undefined) continue;
    return i;
  }
  return -1;
}

export function applyTaskEvents(state: TaskTimelineState, events: RemoteDaemonEvent[]): TaskTimelineState {
  let draft: TaskTimelineState | null = null;
  let lastSeq = state.lastSeq;

  const ensureDraft = (): TaskTimelineState => {
    if (!draft) {
      draft = {
        ...state,
        items: [...state.items],
        nodes: { ...state.nodes },
        ...(state.finalAnswers ? { finalAnswers: { ...state.finalAnswers } } : {}),
        ...(state.followUps ? { followUps: { ...state.followUps } } : {})
      };
    }
    return draft;
  };

  for (const event of events) {
    if (!event || typeof event !== "object" || typeof event.type !== "string") continue;
    const rawSeq = event.seq;
    const hasSeq = typeof rawSeq === "number" && Number.isFinite(rawSeq);
    if (hasSeq && rawSeq <= lastSeq) continue;

    const type = event.type;
    if (!hasSeq && !HANDLED_TYPES.has(type) && !type.startsWith("worktree.")) continue;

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
      for (const key of Object.keys(current.followUps ?? {})) {
        if (Number(key) >= first) delete current.followUps![Number(key)];
      }
      delete current.input;
      delete current.finished;
      current.planPending = false;
      continue;
    }
    if (event.type === "task.follow_ups_changed" &&
        ["deleted", "shifted", "cleared", "failed"].includes(String(event.reason))) {
      current.items = current.items.filter(item => item.kind !== "queued" ||
        (event.followUpId != null && item.followUpId != null && item.followUpId !== event.followUpId));
      continue;
    }
    const seq = hasSeq ? rawSeq : nextLocalSeq(current.items);

    if (type === "dag.plan_created") {
      const plan = (isRecord(event.plan) ? event.plan : { nodes: [] }) as TimelinePlan;
      const round = readRound(event.round) ?? latestRound(current.items) ?? 1;
      const key = `plan:${round}`;
      const idx = current.items.findIndex((it) => it.kind === "plan" && it.key === key);
      if (idx >= 0) {
        const prev = current.items[idx] as Extract<TimelineItem, { kind: "plan" }>;
        current.items[idx] = { ...prev, plan, seq: hasSeq ? Math.max(prev.seq, seq) : prev.seq };
      } else {
        current.items.push({ kind: "plan", key, plan, round, seq });
      }
      const rawNodes = Array.isArray(plan.nodes) ? plan.nodes : [];
      for (const raw of rawNodes) {
        if (!isRecord(raw)) continue;
        const nodeId = readString(raw.id);
        if (!nodeId) continue;
        const nKey = `${round}:${nodeId}`;
        if (!current.nodes[nKey]) {
          current.nodes[nKey] = {
            id: nodeId,
            title: readString(raw.title) || nodeId,
            expertId: readString(raw.expertId),
            status: readString(raw.status) || "pending",
            output: "",
            resultText: "",
            thinking: "",
            phases: [],
            lastSeq: seq,
            round,
            truncated: false
          };
        }
        const itemKey = `node:${round}:${nodeId}`;
        if (!current.items.some((it) => it.kind === "node" && it.key === itemKey)) {
          current.items.push({ kind: "node", key: itemKey, nodeId, round });
        }
      }
      continue;
    }

    if (type === "dag.node_update") {
      const nodeId = readString(event.nodeId);
      if (!nodeId) continue;
      const round = readRound(event.round) ?? inferNodeIdRound(nodeId) ?? 1;
      const nKey = `${round}:${nodeId}`;
      const prev = current.nodes[nKey];
      const outputChunk = typeof event.outputChunk === "string" ? event.outputChunk : "";
      const chunkKind = typeof event.chunkKind === "string" ? event.chunkKind : undefined;
      const thinkingChunk = typeof event.thinkingChunk === "string" ? event.thinkingChunk : "";
      const phase = typeof event.phase === "string" ? event.phase.trim() : "";
      const prevPhases = prev?.phases ?? [];
      const phases = phase && prevPhases[prevPhases.length - 1] !== phase ? [...prevPhases, phase] : prevPhases;
      const appendToResult =
        chunkKind === "text" || (chunkKind === undefined && outputChunk.length > 0 && !STATUS_BANNER_LINE_RE.test(outputChunk.trim()));

      const outMerged = trimTail((prev?.output ?? "") + outputChunk);
      const resMerged = trimTail((prev?.resultText ?? "") + (appendToResult ? outputChunk : ""));
      const thinkMerged = trimTail((prev?.thinking ?? "") + thinkingChunk);

      current.nodes[nKey] = {
        id: nodeId,
        title: (typeof event.title === "string" && event.title) || prev?.title || nodeId,
        expertId: (typeof event.expertId === "string" && event.expertId) || prev?.expertId || "",
        status: (typeof event.status === "string" && event.status) || prev?.status || "pending",
        output: outMerged.text,
        resultText: resMerged.text,
        thinking: thinkMerged.text,
        phases,
        lastSeq: hasSeq ? Math.max(prev?.lastSeq ?? 0, seq) : prev?.lastSeq ?? seq,
        round,
        truncated: Boolean(prev?.truncated || outMerged.truncated)
      };

      const itemKey = `node:${round}:${nodeId}`;
      if (!current.items.some((it) => it.kind === "node" && it.key === itemKey)) {
        current.items.push({ kind: "node", key: itemKey, nodeId, round });
      }
      continue;
    }

    if (type === "plan.review_required") {
      const approvalId = readString(event.approvalId);
      const plan = (isRecord(event.plan) ? event.plan : { nodes: [] }) as TimelinePlan;
      const round = readRound(event.round) ?? latestRound(current.items) ?? 1;
      let idx = findPlanIndex(current.items, round);
      if (idx < 0) {
        idx = current.items.length;
        current.items.push({ kind: "plan", key: `plan:${round}`, plan, round, seq });
      }
      const prev = current.items[idx] as Extract<TimelineItem, { kind: "plan" }>;
      current.items[idx] = {
        ...prev,
        plan,
        approvalId: approvalId || prev.approvalId,
        reviewStatus: "pending",
        seq: hasSeq ? Math.max(prev.seq, seq) : prev.seq
      };
      current.planPending = true;
      continue;
    }

    if (type === "plan.review_resolved" || type === "plan.review_expired") {
      const approvalId = readString(event.approvalId);
      const round = readRound(event.round);
      const idx = findPlanIndex(current.items, round, approvalId);
      if (idx >= 0) {
        const prev = current.items[idx] as Extract<TimelineItem, { kind: "plan" }>;
        if (type === "plan.review_expired" && prev.reviewStatus !== "pending") continue;
        current.items[idx] = {
          ...prev,
          approvalId: approvalId || prev.approvalId,
          reviewStatus:
            type === "plan.review_expired" ? "expired" : event.approved === true ? "approved" : "rejected",
          feedback: typeof event.feedback === "string" ? event.feedback : prev.feedback,
          seq: hasSeq ? Math.max(prev.seq, seq) : prev.seq
        };
      }
      current.planPending = current.items.some((it) => it.kind === "plan" && it.reviewStatus === "pending");
      // A single expiry covers both the plan and its matching approval card.
      if (type !== "plan.review_expired") continue;
    }

    if (type === "approval.required") {
      const approvalId = readString(event.approvalId);
      if (!approvalId) continue;
      const idx = current.items.findIndex((it) => it.kind === "approval" && it.approvalId === approvalId);
      if (idx < 0) {
        current.items.push({
          kind: "approval",
          key: `approval:${approvalId}`,
          approvalId,
          actionType: readString(event.actionType),
          summary: readString(event.summary),
          payload: isRecord(event.payload) ? event.payload : {},
          status: "pending",
          seq
        });
      }
      continue;
    }

    if (type === "approval.resolved" || type === "approval.expired" || type === "plan.review_expired") {
      const approvalId = readString(event.approvalId);
      if (!approvalId) continue;
      const status =
        type !== "approval.resolved" ? "expired" : event.approved === true ? "approved" : "rejected";
      const idx = current.items.findIndex((it) => it.kind === "approval" && it.approvalId === approvalId);
      if (idx >= 0) {
        const prev = current.items[idx] as Extract<TimelineItem, { kind: "approval" }>;
        if (status === "expired" && prev.status !== "pending") continue;
        current.items[idx] = {
          ...prev,
          status,
          auto: typeof event.auto === "boolean" ? event.auto : prev.auto,
          feedback: typeof event.feedback === "string" ? event.feedback : prev.feedback,
          reason: typeof event.reason === "string" ? event.reason : prev.reason,
          seq: hasSeq ? Math.max(prev.seq, seq) : prev.seq
        };
      }
      continue;
    }

    if (type === "job.started" || type === "job.finished") {
      const jobId = readString(event.jobId);
      if (!jobId) continue;
      const idx = current.items.findIndex((it) => it.kind === "job" && it.jobId === jobId);
      const status = readString(event.status) || (type === "job.finished" ? "finished" : "running");
      const command = readString(event.command);
      const exitCode = typeof event.exitCode === "number" ? event.exitCode : null;
      if (idx >= 0) {
        const prev = current.items[idx] as Extract<TimelineItem, { kind: "job" }>;
        current.items[idx] = {
          ...prev,
          command: command || prev.command,
          status,
          exitCode: exitCode ?? prev.exitCode,
          seq: hasSeq ? Math.max(prev.seq, seq) : prev.seq
        };
      } else {
        current.items.push({ kind: "job", key: `job:${jobId}`, jobId, command, status, exitCode, seq });
      }
      continue;
    }

    if (type === "task.follow_up") {
      const round = readRound(event.round) ?? (latestRound(current.items) ?? 1) + 1;
      current.items.push({
        kind: "follow_up",
        key: `follow_up:${round}:${seq}`,
        prompt: readString(event.prompt),
        round,
        seq
      });
      delete current.finished;
      continue;
    }

    if (type === "task.follow_up_queued") {
      current.items.push({
        kind: "queued",
        key: `queued:${seq}`,
        ...(typeof event.followUpId === "number" ? { followUpId: event.followUpId } : {}),
        prompt: readString(event.prompt),
        seq
      });
      continue;
    }

    if (type === "task.vision_analyzed") {
      current.items.push({
        kind: "vision",
        key: `vision:${seq}`,
        summary: readString(event.summary),
        attachmentIds: Array.isArray(event.attachmentIds)
          ? event.attachmentIds.filter((x): x is string => typeof x === "string")
          : [],
        seq
      });
      continue;
    }

    if (type === "task.final_answer") {
      const round = readRound(event.round) ?? latestRound(current.items) ?? 1;
      const text = readString(event.finalAnswer).trim();
      const status = readString(event.status) || "completed";
      const sourceNodeId = readString(event.sourceNodeId) || undefined;
      if (text) {
        current.finalAnswers = {
          ...(current.finalAnswers ?? {}),
          [round]: { round, text, status, ...(sourceNodeId ? { sourceNodeId } : {}) }
        };
      }
      const followUp = parseTimelineFollowUp(event.followUp);
      if (followUp) {
        current.followUps = { ...(current.followUps ?? {}), [round]: followUp };
      }
      continue;
    }

    if (type === "task.round_settled") {
      const round = readRound(event.round) ?? latestRound(current.items) ?? 1;
      const text = readString(event.finalAnswer).trim();
      const status = readString(event.status) || "completed";
      if (text && !current.finalAnswers?.[round]) {
        current.finalAnswers = {
          ...(current.finalAnswers ?? {}),
          [round]: { round, text, status }
        };
      }
      const followUp = parseTimelineFollowUp(event.followUp);
      if (followUp) {
        current.followUps = { ...(current.followUps ?? {}), [round]: followUp };
      }
      continue;
    }

    if (type === "task.finished") {
      const status = readString(event.status) || "completed";
      const error = readString(event.error) || undefined;
      const receiptSummary = readString(event.receiptSummary) || undefined;
      const round = readRound(event.round) ?? latestRound(current.items) ?? 1;
      const terminalAnswer = readString(event.finalAnswer).trim();
      if (terminalAnswer && !current.finalAnswers?.[round]) {
        current.finalAnswers = {
          ...(current.finalAnswers ?? {}),
          [round]: { round, text: terminalAnswer, status }
        };
      }
      const followUp = parseTimelineFollowUp(event.followUp);
      if (followUp && (status === "completed" || status === "failed")) {
        current.followUps = { ...(current.followUps ?? {}), [round]: followUp };
      } else if (status !== "completed" && current.followUps?.[round]) {
        delete current.followUps[round];
      }
      current.input = status === "waiting_input" ? parseTimelineInput(event.input) : undefined;
      const key = `finished:${round}`;
      const idx = current.items.findIndex((it) => it.kind === "finished" && it.key === key);
      if (idx >= 0) {
        const prev = current.items[idx] as Extract<TimelineItem, { kind: "finished" }>;
        current.items[idx] = { ...prev, status, error, ...(receiptSummary && { receiptSummary }), seq: hasSeq ? Math.max(prev.seq, seq) : prev.seq };
      } else {
        current.items.push({ kind: "finished", key, status, error, ...(receiptSummary && { receiptSummary }), seq });
      }
      current.finished = status;
      for (let i = 0; i < current.items.length; i += 1) {
        const it = current.items[i];
        if (it.kind === "plan" && it.reviewStatus === "pending") {
          current.items[i] = { ...it, reviewStatus: "expired" };
        } else if (it.kind === "approval" && it.status === "pending") {
          current.items[i] = { ...it, status: "expired" };
        }
      }
      current.planPending = false;
      continue;
    }

    if (type.startsWith("worktree.")) {
      current.items.push({
        kind: "worktree",
        key: `worktree:${seq}`,
        action: type.slice("worktree.".length),
        branch: typeof event.branch === "string" ? event.branch : undefined,
        changedFiles: typeof event.changedFiles === "number" ? event.changedFiles : undefined,
        diffStat: typeof event.diffStat === "string" ? event.diffStat : undefined,
        seq
      });
    }
  }

  return draft ?? state;
}
