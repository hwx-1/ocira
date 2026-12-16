/**
 * 群聊「并行协作」批次的数据模型：把一次派活产生的多个 Bot 任务聚合成可分屏展示的 pane，
 * 供 GroupBatchSplit 渲染「收起=结果速览 / 展开=多栏进度详情」两种形态。
 * 仅做展示态聚合，事实全部来自群消息与 task 事件流。
 */
import type { GroupTaskStepItem, GroupTaskStreamItem } from "../hooks/useCollab";
import { parseGeneratedAssets } from "./generated-assets";
import { groupTaskOutcome } from "./group-recovery";
import type { GroupMemberState, GroupMessageView, WorkerInfo } from "./workspace-types";

export interface GroupBatchDispatch {
  botId: string;
  botName: string;
  workerId: string;
  taskId: string;
  status: string;
  /** An individual dispatch may fail before its worker exists. */
  error?: string;
}

export interface GroupBatchItem {
  botId: string;
  botName: string;
  workerId: string;
  taskId: string;
  status: GroupMemberState;
  /** 该任务是否有待人工审批（跨消息流的 approval 卡片） */
  awaitingApproval: boolean;
  steps: GroupTaskStepItem[];
  completedSteps: number;
  /** 收起态的一行进展：当前步骤 / 阶段 / 失败原因 */
  currentLabel: string;
  /** 最终结果正文（未清洗） */
  result: string;
  error?: string;
  branch?: string;
  changedFiles?: number;
  resultMessageId?: number;
  /** 已结束（completed / failed / cancelled / interrupted），用于决定自动收起 */
  terminal: boolean;
}

const TERMINAL_STATES = new Set<GroupMemberState>(["completed", "failed", "cancelled", "interrupted"]);

export function isTerminalState(status: GroupMemberState): boolean {
  return TERMINAL_STATES.has(status);
}

const ORCHESTRATOR_MARKER_RE =
  /^\s*(?:🧠\s*\[主控强模型\]|📋\s*\[计划生成完毕\]|🧭\s*\[路由纠正\]|▶\s*\[启动节点\s|✅\s*\[节点完成\s|🏁\s*\[DAG 编排流水线|⚠️\s*(?:\[验证未通过\]|前置依赖节点执行失败)|⏹\s*(?:\[节点已取消\s|\[任务已取消\]|任务已取消)|❌\s*(?:\[节点执行异常\s|\[编排器异常\]|\[本轮全部节点失败\])|🔄\s*\[触发自动修复闭环\]|🛑\s*(?:\[自愈终止\]|\[无法自动修复\])|⏸\s*\[计划已驳回).*$/;

/** 清洗群聊总结内容：剔除内部编排协议行与冗长工具异常前缀，保留干净可读的 Markdown 结论 */
export function cleanGroupSummary(raw: string): string {
  if (!raw) return "";
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => !ORCHESTRATOR_MARKER_RE.test(line))
    .map((line) =>
      line.replace(/^AI_ToolExecutionError:\s*Error executing tool\s+([\w.-]+):\s*/i, "工具 `$1` 执行异常：")
    );
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** 结构化步骤优先取任务流；老消息里没有 steps 时，回退到 plan 消息 + node 状态推导 */
export function deriveTaskSteps(
  stream: GroupTaskStreamItem | undefined,
  progressMsgs: GroupMessageView[]
): GroupTaskStepItem[] {
  if (stream?.steps && stream.steps.length > 0) return stream.steps;
  const planMsg = [...progressMsgs].reverse().find((m) => m.meta?.kind === "plan" && Array.isArray(m.meta?.steps));
  if (!planMsg) return [];
  const rawSteps = planMsg.meta?.steps as Array<{ id?: string; title?: string }>;
  const nodeStates = new Map<string, GroupTaskStepItem["status"]>();
  for (const pm of progressMsgs) {
    const nid = typeof pm.meta?.nodeId === "string" ? pm.meta.nodeId : "";
    const st = typeof pm.meta?.status === "string" ? pm.meta.status : "";
    if (nid && (st === "running" || st === "completed" || st === "failed")) {
      nodeStates.set(nid, st);
    }
  }
  return rawSteps.map((s) => {
    const id = String(s.id ?? "");
    return {
      id,
      title: String(s.title ?? id),
      status: nodeStates.get(id) ?? "pending"
    };
  });
}

function resolveStatus(
  dispatch: GroupBatchDispatch,
  stream: GroupTaskStreamItem | undefined,
  resultMsg: GroupMessageView | undefined,
  waitingForInput: boolean,
  awaitingApproval: boolean,
  workerState: WorkerInfo["state"] | undefined
): GroupMemberState {
  if (!dispatch.taskId && dispatch.status === "failed") return "failed";
  if (resultMsg) return groupTaskOutcome(resultMsg.meta?.status) ?? (resultMsg.meta?.error ? "failed" : "completed");
  if (stream && isTerminalState(stream.status)) return stream.status;
  const workerOutcome = groupTaskOutcome(workerState);
  if (workerOutcome && isTerminalState(workerOutcome)) return workerOutcome;
  if (awaitingApproval || workerState === "awaiting_approval") return "awaiting_approval";
  if (waitingForInput || stream?.status === "waiting_input" || workerOutcome === "waiting_input") return "waiting_input";
  if (workerState === "queued" || workerState === "running") return workerState;
  if (stream?.status === "running") return "running";
  return groupTaskOutcome(dispatch.status) ?? (dispatch.status === "queued" ? "queued" : "running");
}

/** Aggregate both live events and durable receipts. Older results from the same worker must
 * not hide a new round: the daemon writes an explicit start receipt for each round. */
export function buildBatchItems({
  dispatches,
  taskMessages,
  streams,
  pendingApprovalTaskIds,
  workers
}: {
  dispatches: GroupBatchDispatch[];
  taskMessages: Map<string, GroupMessageView[]>;
  streams: Record<string, GroupTaskStreamItem>;
  pendingApprovalTaskIds: Set<string>;
  workers?: ReadonlyMap<string, WorkerInfo>;
}): GroupBatchItem[] {
  return dispatches.map((dispatch) => {
    const messages = taskMessages.get(dispatch.taskId) ?? [];
    let lastStart = messages.length - 1;
    while (lastStart > 0) {
      const message = messages[lastStart];
      if (message.kind === "progress" && (message.meta?.kind === "task_started" ||
        (message.meta?.status === "running" && message.content === "开始执行任务"))) break;
      lastStart--;
    }
    const currentRound = lastStart === 0 ? messages : messages.slice(lastStart);
    const resultMsg = [...currentRound].reverse().find((m) => m.kind === "result");
    const progressMsgs = currentRound.filter((m) => m.kind === "progress");
    const latestWait = progressMsgs.some((m) => m.meta?.status === "waiting_input");
    const stream = streams[dispatch.taskId];
    const worker = workers?.get(dispatch.workerId);
    const status = resolveStatus(dispatch, stream, resultMsg, latestWait, pendingApprovalTaskIds.has(dispatch.taskId),
      worker?.taskId === dispatch.taskId ? worker.state : undefined);
    const awaitingApproval = status === "awaiting_approval";
    const steps = deriveTaskSteps(stream, progressMsgs);
    const completedSteps = steps.filter((s) => s.status === "completed").length;
    const runningStep = steps.find((s) => s.status === "running");
    const latestProgress = progressMsgs.at(-1)?.content;
    const result =
      (typeof resultMsg?.meta?.result === "string" ? resultMsg.meta.result : "") || stream?.output || "";
    const error = resultMsg?.meta?.error || stream?.error || dispatch.error;
    const branchMsg = [...messages].reverse().find((m) => m.kind === "progress" && typeof m.meta?.branch === "string");
    const branch = stream?.branch ?? (branchMsg?.meta?.branch as string | undefined);
    const changedFiles =
      typeof branchMsg?.meta?.changedFiles === "number" ? branchMsg.meta.changedFiles : undefined;

    const streamLabel = [stream?.nodeTitle, stream?.phase].filter(Boolean).join(" · ");
    const currentLabel =
      status === "completed"
        ? "已完成"
        : status === "failed"
          ? error?.split("\n")[0] || cleanGroupSummary(result).split("\n")[0] || "执行失败"
          : status === "cancelled"
            ? "已取消"
            : status === "interrupted"
              ? "已中断"
              : status === "awaiting_approval"
                ? "等待人工审批后继续执行"
                : status === "waiting_input"
                  ? "等待你的回答"
                  : status === "queued" ? "排队中" : runningStep?.title || streamLabel || latestProgress || "正在执行…";

    return {
      botId: dispatch.botId,
      botName: dispatch.botName,
      workerId: dispatch.workerId,
      taskId: dispatch.taskId,
      status,
      awaitingApproval,
      steps,
      completedSteps,
      currentLabel: currentLabel.trim(),
      result,
      error,
      branch,
      changedFiles,
      resultMessageId: resultMsg?.id,
      terminal: isTerminalState(status)
    };
  });
}

/**
 * 展开态每行放几个对话区：
 * - 1 个铺满；2 个尽量并排；3 个优先一排三栏；
 * - 4 个在宽度足够时一排四栏，否则退成 2×2（避免 3+1 的孤行）；
 * - 5 个以上最多 3 栏，避免 pane 过窄。
 */
export function resolvePaneColumns(count: number, width: number, gap = 10): number {
  if (count <= 1) return 1;
  if (width <= 0) return count >= 5 ? 3 : count;
  const fit = (minPane: number) => Math.max(1, Math.floor((width + gap) / (minPane + gap)));
  if (count === 2) return fit(240) >= 2 ? 2 : 1;
  if (count === 3) return fit(225) >= 3 ? 3 : fit(240) >= 2 ? 2 : 1;
  if (count === 4) return fit(195) >= 4 ? 4 : fit(240) >= 2 ? 2 : 1;
  return Math.min(3, fit(195));
}

/** 收起态每个 Bot 的一行摘要：有结果看结果，没结果看当前运行进展 */
export function batchItemSummary(item: GroupBatchItem): string {
  if (item.status === "completed") return cleanBatchSummary(item.result);
  if (item.status === "failed") return cleanGroupSummary(item.error ?? "").split("\n")[0] || item.currentLabel || "执行失败";
  if (item.status === "cancelled") return "已取消";
  if (item.status === "waiting_input") return "等待你的回答";
  if (item.status === "interrupted") return cleanBatchSummary(item.result) || "已中断";
  return item.currentLabel || "正在执行…";
}

/** 清洁后的结论去掉「已生成素材」清单：速览只给一句话，素材以卡片形式在分栏里看 */
function cleanBatchSummary(raw: string | undefined): string {
  const cleaned = cleanGroupSummary(raw ?? "");
  if (!cleaned) return "";
  const { body, assets } = parseGeneratedAssets(cleaned);
  if (assets.length === 0) return cleaned;
  return body || `已生成 ${assets.length} 个素材`;
}
