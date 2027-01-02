import { useConfirmAction } from "./ConfirmAction";
import { ChangeCounts, FileTypeIcon, gitTone, GIT_TEXT_CLASS } from "../lib/file-icons";
import { taskFeedbackState, TaskState } from "./TaskFeedback";
import { activeWorkflow } from "../lib/workflow-state";
import { nodeRoundOf } from "./visual/agent-visual-model";
import { canGrantConversation, isDockApproval } from "../lib/decision-queue";
import { DecisionCard, DecisionContext } from "./visual/DecisionCard";
import { ApprovalBoundary, ApprovalOnceNote } from "./visual/ApprovalBoundary";
import { useI18n } from "../lib/i18n";
import { ComputerApproval, ComputerUseMiniWindow, ComputerUseRecap, formatActionLabel } from "./visual/ComputerUseMiniWindow";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleSlash,
  CircleX,
  FileDiff,
  GitBranch,
  GitMerge,
  Image as ImageIcon,
  Loader2,
  Network,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  X
} from "lucide-react";
import { DEFAULT_GENERAL_EXPERT_ID, displayTaskTitle, MAX_TASK_ATTACHMENTS, type TaskModelChoice, type ExpertConfig } from "@myagent/protocol-sdk";
import { DocumentCards } from "./thread/DocumentCards";
import { isImageAttachment, type AttachmentDisplay } from "../lib/document-attachments";
import { EMPTY_ATTACHMENT_PREVIEWS, useAttachmentPreviews, type AttachmentPreview } from "../lib/attachment-cache";
import { daemonRpc } from "../lib/daemon-rpc";
import { parseGeneratedAssets } from "../lib/generated-assets";
import { chatScrollColumn } from "../lib/layout-column";
import { SCROLL_PIN_THRESHOLD_PX, useScrollAnchor } from "../lib/scroll-anchor";
import {
  baseName,
  getFinalAnswer,
  getNodeResultText,
  getTurnFollowUp,
  isSystemNodeId,
  swarmForRound,
  type ApprovalItem,
  type EphemeralSwarmView,
  type NodeState,
  type NodeStep,
  type TaskDetail,
  type TaskSummary,
  type TimelineItem
} from "../lib/workspace-types";
import { DiffView } from "./DiffView";
import { DesktopToolbar } from "./RightDock";
import { ThreadActions } from "./thread/ThreadActions";
import { EphemeralSwarmCard } from "./EphemeralSwarmCard";
import { RunningOperation } from "./thread/RunningOperation";
import { ActivityLog, type FileChangeStat } from "./thread/ActivityLog";
import { GeneratedAssetCards } from "./thread/GeneratedAssetCards";
import { Markdown } from "./thread/Markdown";
import { JumpToLatestButton } from "./thread/JumpToLatestButton";
import { useJumpToLatest } from "../hooks/useJumpToLatest";
import { PlanChecklist } from "./thread/PlanChecklist";
import { AssistantReply } from "./thread/AssistantReply";
import { failureExplanation } from "../lib/task-answer";
import { StageFollowUpCard } from "./thread/StageFollowUpCard";
import { COMPACTING_LABEL, ProcessSummaryBar, WorkingIndicator, useEnterOnce } from "./thread/ThreadPrimitives";
import { MessageControls } from "./thread/MessageControls";
import { WaitingQueueBar } from "./thread/WaitingQueueBar";
import {
  describeCurrentActivity,
  formatDuration,
  splitFinalAnswer,
  summarizeSteps
} from "./thread/activity-model";

interface WaitingFollowUp {
  id: number;
  prompt: string;
  attachmentIds?: string[];
  lastError?: string;
}

interface TaskThreadProps {
  onInspected?: () => void;
  files: FileChangeStat[];
  task: TaskSummary;
  detail: TaskDetail | undefined;
  experts: ExpertConfig[];
  pendingApprovals: ApprovalItem[];
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean, feedback?: string) => void;
  onRefresh: () => void;
  onOpenWeb: () => void;
  changesOpen: boolean;
  toolbar?: React.ReactNode;
  memoryDisabled?: boolean;
  onOpenChanges: (filePath?: string) => void;
  onOpenFiles?: () => void;
  onDiscardWorktree?: () => void;
  onEditPrompt?: (newPrompt: string, attachmentIds: string[], round: number) => Promise<void> | void;
  /** 点击阶段提示卡中的下一步建议，直接发送为下一轮追问 */
  onSendFollowUp?: (prompt: string) => Promise<void> | void;
  /** 点击编辑图标，把建议填入底部输入框便于二次修改 */
  onFillFollowUp?: (prompt: string) => void;
  followUpDisabled?: boolean;
  retryChoice?: TaskModelChoice;
  computerWindowNonce?: number;
  /** 对话内悬浮执行面板 */
  executionOpen: boolean;
  executionPanel?: React.ReactNode;
  /** 切换执行视图的展开/收起 */
  onToggleExecution: () => void;
  /** 展开悬浮执行视图，并可选聚焦到某个任务节点 */
  onOpenExecution?: (nodeId?: string) => void;
  /** 群聊任务跳转查看时提供返回群聊入口与来源标识 */
  backLabel?: string;
  onBack?: () => void;
  sourceLabel?: string;
  composer: React.ReactNode;
}

interface TurnGroup {
  key: string;
  /** 对话轮次序号（首轮 = 1，每次跟进 +1），用于按轮次归属协同面板等轮内状态 */
  round: number;
  prompt: string;
  attachmentIds: string[];
  items: TimelineItem[];
}

const CHIP = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";
const CHIP_GRAY = `${CHIP} bg-active text-fg-muted`;
const CHIP_GREEN = `${CHIP} bg-green-bg text-green`;
const CHIP_RED = `${CHIP} bg-red-bg text-red`;
const META_ROW = "flex items-center gap-1.5 py-0.5 text-xs text-fg-faint";
/** 本轮无附件产物时的空数组常量：行内 `?? []` 会每次渲染产生新引用，打断 TurnSection 的 memo */
const EMPTY_ARTIFACTS: AttachmentDisplay[] = [];

/** 轮次 key：只用轮次序号（重复轮次补序号），不再拼 turns.length，分组重算时保持稳定 */
function makeRoundKeyFactory(): (round: number) => string {
  const seen = new Map<number, number>();
  return (round: number) => {
    const n = seen.get(round) ?? 0;
    seen.set(round, n + 1);
    return n === 0 ? `round_${round}` : `round_${round}#${n}`;
  };
}

/** 按首轮 + 每次 follow_up 将时间线切分为多轮对话回合（并聚合每轮关联的图片附件 ID） */
function groupTimelineTurns(initialPrompt: string, initialAttachmentIds: string[], items: TimelineItem[]): TurnGroup[] {
  const roundKey = makeRoundKeyFactory();
  const turns: TurnGroup[] = [{ key: roundKey(1), round: 1, prompt: initialPrompt, attachmentIds: [...initialAttachmentIds], items: [] }];
  let current = turns[0];
  let roundIdx = 1;
  for (const item of items) {
    if (item.kind === "follow_up") {
      roundIdx += 1;
      const round = item.round || roundIdx;
      current = {
        // 只用轮次单调递增：不再拼 turns.length，分组重算时 key 不会变
        key: roundKey(round),
        round,
        prompt: item.prompt,
        attachmentIds: [...(item.attachmentIds ?? [])],
        items: []
      };
      turns.push(current);
    } else {
      if (item.kind === "vision" && item.attachmentIds.length > 0) {
        for (const id of item.attachmentIds) {
          if (!current.attachmentIds.includes(id)) current.attachmentIds.push(id);
        }
      }
      const owner = (item.kind === "artifact" || item.kind === "guardian-review") && item.round ? [...turns].reverse().find((turn) => turn.round === item.round) : undefined;
      (owner ?? current).items.push(item);
    }
  }
  return turns;
}

/** 收集本轮中出现的全部节点（按出现顺序去重） */
function collectTurnNodes(items: TimelineItem[], detail: TaskDetail | undefined): NodeState[] {
  if (!detail) return [];
  const seen = new Set<string>();
  const result: NodeState[] = [];
  for (const item of items) {
    if (item.kind !== "node" || seen.has(item.nodeId)) continue;
    const node = detail.nodes[item.nodeId];
    if (node) {
      seen.add(item.nodeId);
      result.push(node);
    }
  }
  return result;
}

/** 逐项引用相等（流式增量追加时，已存在的条目/字段引用不变） */
function sameShallowList<T>(a: readonly T[] | undefined, b: readonly T[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((entry, i) => entry === b[i]);
}

function sameEntryMap<T>(a: Record<string, T>, b: Record<string, T>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => a[key] === b[key]);
}

/** 用 ref 转发最新实现得到引用稳定的回调：父组件每次渲染传新闭包时，memo 子组件仍能跳过 */
function useStableCallback<A extends unknown[], R>(fn: ((...args: A) => R) | undefined): (...args: A) => R | undefined {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current?.(...args), []);
}

/** 按本轮附件 ID 切片预览映射：跨轮新增/加载图片时，其它轮次的 attachmentPreviews 引用保持不变 */
export function sliceTurnPreviews(
  prev: Record<string, AttachmentPreview> | undefined,
  previews: Record<string, AttachmentPreview>,
  attachmentIds: readonly string[]
): Record<string, AttachmentPreview> {
  if (attachmentIds.length === 0) return EMPTY_ATTACHMENT_PREVIEWS;
  let next: Record<string, AttachmentPreview> | null = null;
  for (const id of attachmentIds) {
    const hit = previews[id];
    if (hit) {
      if (!next) next = {};
      next[id] = hit;
    }
  }
  const resolved = next ?? EMPTY_ATTACHMENT_PREVIEWS;
  return prev && sameEntryMap(prev, resolved) ? prev : resolved;
}

/** 比较按轮裁剪后的临时多 Agent 协同视图：跨轮 swarm 更新时复用历史轮次的旧对象 */
function sameSwarmView(a: EphemeralSwarmView | undefined, b: EphemeralSwarmView | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.destroyed === b.destroyed
    && a.destroyedCount === b.destroyedCount
    && a.destroyReason === b.destroyReason
    && a.destroyedRound === b.destroyedRound
    && sameShallowList(a.agents, b.agents)
    && sameShallowList(a.tasks, b.tasks)
    && sameShallowList(a.actions, b.actions)
  );
}

/**
 * TurnSection 只需要本轮相关的 detail 切片：本轮引用的节点 + 本轮的收口答案 / 追问 / 工作流 / 电脑操作等。
 * 流式期间 detail 每 32ms 重建一次，切片内字段全部与上一版引用相同时直接复用上一版对象，
 * 让 React.memo 的 TurnSection 只有内容真正变化的那一轮才重渲染。
 */
export function sliceTurnDetail(
  prev: TaskDetail | undefined,
  detail: TaskDetail,
  round: number,
  items: TimelineItem[],
  extraNodeIds: string[] = [],
  isLastTurn = true
): TaskDetail {
  const nodeIds = new Set<string>(extraNodeIds);
  for (const item of items) if (item.kind === "node") nodeIds.add(item.nodeId);
  const nodes: Record<string, NodeState> = {};
  for (const id of nodeIds) {
    const node = detail.nodes[id];
    if (node) nodes[id] = node;
  }
  const sliceItems = prev && sameShallowList(prev.items, items) ? prev.items : items;
  const finalAnswer = detail.finalAnswers?.[round];
  const roundFollowUp = detail.roundFollowUps?.[round];
  const finalAnswers = finalAnswer ? { [round]: finalAnswer } : undefined;
  const roundFollowUps = roundFollowUp ? { [round]: roundFollowUp } : undefined;
  const editableWorkflow = detail.editableWorkflow?.round === round ? detail.editableWorkflow : undefined;
  const workflowRound = detail.workflowRound === round ? detail.workflowRound : undefined;
  const input = isLastTurn ? detail.input : undefined;
  const rawComputerActions = detail.computerActions?.filter((a) => a.round === round);
  const computerActions = rawComputerActions && rawComputerActions.length > 0
    ? (prev?.computerActions && sameShallowList(prev.computerActions, rawComputerActions)
      ? prev.computerActions : rawComputerActions)
    : undefined;
  const computerRound = computerActions
    ? (detail.computerRound === round || (round === 1 && detail.computerRound === undefined)
      ? detail.computerRound : 0)
    : undefined;
  if (
    prev
    && sliceItems === prev.items
    && sameEntryMap(prev.nodes, nodes)
    && prev.finalAnswers?.[round] === finalAnswer
    && prev.roundFollowUps?.[round] === roundFollowUp
    && prev.loaded === detail.loaded
    && prev.historyPruned === detail.historyPruned
    && prev.syncError === detail.syncError
    && prev.finished === detail.finished
    && prev.activeAttemptId === detail.activeAttemptId
    && prev.editableWorkflow === editableWorkflow
    && prev.workflowRound === workflowRound
    && prev.workflowLog === undefined
    && prev.input === input
    && prev.worktree === detail.worktree
    && prev.swarm === undefined
    && prev.computerActions === computerActions
    && prev.computerRound === computerRound
  ) return prev;
  return {
    items: sliceItems,
    nodes,
    lastSeq: detail.lastSeq,
    loaded: detail.loaded,
    historyPruned: detail.historyPruned,
    syncError: detail.syncError,
    finished: detail.finished,
    activeAttemptId: detail.activeAttemptId,
    editableWorkflow,
    workflowRound,
    workflowLog: undefined,
    input,
    worktree: detail.worktree,
    swarm: undefined,
    computerActions,
    computerRound,
    finalAnswers,
    roundFollowUps
  };
}

/** TurnSection 的一整份稳定视图：本轮分组 + detail 切片 + 协同视图 + 本轮产物 + 本轮附件预览 */
interface TurnView {
  turn: TurnGroup;
  detail: TaskDetail;
  swarm?: EphemeralSwarmView;
  swarmSource?: EphemeralSwarmView;
  swarmRound: number;
  artifacts: AttachmentDisplay[];
  attachmentPreviews: Record<string, AttachmentPreview>;
}

type RoundArtifact = AttachmentDisplay & { round?: number };

function stabilizeTurnView(
  prev: TurnView | undefined,
  turn: TurnGroup,
  detail: TaskDetail,
  rounds: Set<number>,
  isLastTurn: boolean,
  fallbackArtifacts: RoundArtifact[],
  attachmentPreviews: Record<string, AttachmentPreview>
): TurnView {
  const turnChanged = !prev
    || prev.turn.key !== turn.key
    || prev.turn.round !== turn.round
    || prev.turn.prompt !== turn.prompt
    || !sameShallowList(prev.turn.attachmentIds, turn.attachmentIds)
    || !sameShallowList(prev.turn.items, turn.items);
  const stableTurn = turnChanged ? turn : prev!.turn;
  const candidateSwarm = prev && prev.swarmSource === detail.swarm && prev.swarmRound === turn.round
    ? prev.swarm : swarmForRound(detail.swarm, turn.round);
  const swarm = prev && sameSwarmView(prev.swarm, candidateSwarm) ? prev.swarm : candidateSwarm;
  const extraNodeIds: string[] = [];
  if (swarm) {
    for (const agent of swarm.agents) extraNodeIds.push(agent.id);
    for (const task of swarm.tasks) {
      if (task.publisherAgentId) extraNodeIds.push(task.publisherAgentId);
      if (task.claimedByAgentId) extraNodeIds.push(task.claimedByAgentId);
      if (task.assigneeAgentId) extraNodeIds.push(task.assigneeAgentId);
    }
  }
  const slice = sliceTurnDetail(prev?.detail, detail, turn.round, stableTurn.items, extraNodeIds, isLastTurn);
  const artifacts = fallbackArtifacts.filter((file) =>
    file.round == null || !rounds.has(file.round) ? isLastTurn : file.round === turn.round);
  const stableArtifacts = prev && sameShallowList(prev.artifacts, artifacts) ? prev.artifacts : artifacts;
  const stablePreviews = sliceTurnPreviews(prev?.attachmentPreviews, attachmentPreviews, stableTurn.attachmentIds);
  if (prev && prev.turn === stableTurn && prev.detail === slice && prev.swarm === swarm
    && prev.swarmSource === detail.swarm && prev.swarmRound === turn.round
    && prev.artifacts === stableArtifacts && prev.attachmentPreviews === stablePreviews) return prev;
  return {
    turn: stableTurn,
    detail: slice,
    swarm,
    swarmSource: detail.swarm,
    swarmRound: turn.round,
    artifacts: stableArtifacts,
    attachmentPreviews: stablePreviews
  };
}

/** 提取失败节点中的错误摘要，避免失败原因被折叠隐藏 */
function extractTurnError(allNodes: NodeState[]): string {
  const failedNodes = allNodes.filter((n) => n.status === "failed");
  for (let i = failedNodes.length - 1; i >= 0; i--) {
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

export function TaskThread(props: TaskThreadProps) {
  const {
    task,
    detail,
    experts,
    pendingApprovals,
    approvalBusy,
    onResolve,
    onRefresh,
    onOpenWeb,
    changesOpen,
    toolbar,
    onOpenChanges,
    onDiscardWorktree,
    onEditPrompt,
    onSendFollowUp,
    onFillFollowUp,
    followUpDisabled,
    retryChoice,
    computerWindowNonce,
    executionOpen,
    executionPanel,
    onToggleExecution,
    onOpenExecution,
    backLabel,
    onBack,
    sourceLabel,
    composer
  } = props;

  const [lightboxImage, setLightboxImage] = useState<AttachmentPreview | null>(null);
  const narrowChat = changesOpen;
  const [queuedFollowUps, setQueuedFollowUps] = useState<WaitingFollowUp[]>([]);
  const confirmAction = useConfirmAction(task.id);
  const [recalling, setRecalling] = useState(false);
  const [recallError, setRecallError] = useState<string | null>(null);
  // 切换会话后详情异步加载：首次加载完成前强制贴底，避免停在顶部
  const forceBottomRef = useRef(true);
  // 执行浮窗不影响聊天流，仅在任务切换时按离开前的锚点恢复位置
  const { ref: scrollRef, pinnedRef } = useScrollAnchor<HTMLDivElement>({
    key: `task-thread:${task.id}`,
    enabled: true,
    shouldFreeze: () => forceBottomRef.current
  });

  // 实时同步当前任务的等待处理消息队列（支持编辑 / 删除 / 一键发送打断当前未完成任务）
  useEffect(() => {
    let cancelled = false;
    let generation = 0;
    const loadQueue = () => {
      const request = ++generation;
      daemonRpc
        .request<{ items: WaitingFollowUp[] }>("task.followUp.list", {
          taskId: task.id
        })
        .then((res) => {
          if (!cancelled && request === generation) setQueuedFollowUps(Array.isArray(res?.items) ? res.items : []);
        })
        .catch(() => undefined);
    };
    loadQueue();
    const offState = daemonRpc.onState(state => { if (state === "open") loadQueue(); });
    const unsub = daemonRpc.onEvent((ev) => {
      const type = String(ev.type ?? "");
      if (
        (type === "task.follow_ups_changed" || type === "task.follow_up_queued" || type === "task.follow_up") &&
        ev.taskId === task.id
      ) {
        loadQueue();
      }
    });
    return () => {
      cancelled = true;
      offState();
      unsub();
    };
  }, [task.id]);

  const fileStats = props.files;
  const totalAdditions = useMemo(
    () => fileStats.reduce((s, f) => s + f.additions, 0),
    [fileStats]
  );
  const totalDeletions = useMemo(
    () => fileStats.reduce((s, f) => s + f.deletions, 0),
    [fileStats]
  );
  const isTaskFinished = task.status === "completed" || task.status === "failed" || task.status === "cancelled";

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    // 容器被 display:none 隐藏时布局盒不存在（clientHeight 为 0），此时浏览器归零 scrollTop 触发的
    // 滚动事件不代表用户上滑，忽略它以免把锚点覆盖成「顶部」
    if (el.clientHeight === 0) return;
    // 切换会话后的首次加载期间强制贴底，忽略内容撑高触发的滚动事件，避免误判为「用户上滑」
    if (forceBottomRef.current) return;
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < SCROLL_PIN_THRESHOLD_PX;
  };

  // 详情异步加载完成 / 实时增量时贴到最新消息；用 layout effect 在绘制前滚动，避免滚动锚定把视图留在顶部
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (forceBottomRef.current || pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
      if (detail?.loaded) forceBottomRef.current = false;
    }
  }, [detail, task.id]);

  useEffect(() => {
    forceBottomRef.current = true;
    pinnedRef.current = true;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setLightboxImage(null);
    setRecallError(null);
  }, [task.id]);

  // 上游每次渲染都可能给出新的 pendingApprovals 数组（filter 结果）：
  // 审批 ID 集合未变时沿用上一份 Set，避免流式渲染期间打断 TurnSection 的 memo
  const pendingSignature = JSON.stringify(pendingApprovals.map((a) => a.approvalId));
  const pendingIdsRef = useRef<{ signature: string; ids: Set<string> }>({ signature: "", ids: new Set<string>() });
  if (pendingIdsRef.current.signature !== pendingSignature) {
    pendingIdsRef.current = { signature: pendingSignature, ids: new Set(pendingApprovals.map((a) => a.approvalId)) };
  }
  const pendingIds = pendingIdsRef.current.ids;
  const expertName = useCallback((id: string) =>
    id === DEFAULT_GENERAL_EXPERT_ID ? "通用助手" : (experts.find((e) => e.id === id)?.name ?? id), [experts]);
  const turns = useMemo(
    () => groupTimelineTurns(task.prompt, task.attachmentIds ?? [], detail?.items ?? []),
    [task.prompt, task.attachmentIds, detail?.items]
  );
  /**
   * 「N 条新消息 / 回到最新消息」悬浮按钮：本组件自己的贴底跟随（pinnedRef +
   * useLayoutEffect）保持不变，这里只统计用户离开底部后的新增条目并浮出按钮。
   */
  const visibleTurns = useMemo(() => turns.filter(turn => turn.round !== 1 || turn.prompt || turn.attachmentIds.length), [turns]);
  const mutable = detail?.loaded && !task.workerId && !task.groupId && !task.parentTaskId && !task.untrustedEvent
    && !recalling && !queuedFollowUps.length && !pendingApprovals.length;
  // 撤回动作读取最新状态（含每 32ms 变化的 lastSeq），但回调本身保持引用稳定，避免打断 TurnSection 的 memo
  const recallStateRef = useRef({ recalling, visibleTurns, task, detail, confirmAction });
  recallStateRef.current = { recalling, visibleTurns, task, detail, confirmAction };
  const recallTurn = useCallback(async (round: number) => {
    const { recalling, visibleTurns, task, detail, confirmAction } = recallStateRef.current;
    if (recalling) return;
    const later = visibleTurns.some(turn => turn.round > round);
    const count = visibleTurns.filter(turn => turn.round >= round).length;
    const stopping = task.status === "running" || task.status === "queued";
    const scope = later ? `本轮及之后的 ${count} 轮对话` : "本轮对话";
    if (!await confirmAction({ title: `${stopping ? "停止当前执行并" : ""}撤回${scope}？`,
      description: "已执行的文件修改会保留。", confirmLabel: stopping ? "停止并撤回" : "撤回", tone: "danger" })) return;
    setRecalling(true);
    setRecallError(null);
    try {
      await daemonRpc.request("task.recallTurn", {
        taskId: task.id, round, expectedRound: task.round ?? 1, lastSeq: detail?.lastSeq, attemptId: detail?.activeAttemptId,
        stopRunning: task.status === "running" || task.status === "queued"
      });
      // The daemon broadcasts the committed boundary. useWorkspace rebuilds from that event.
    } catch (err) {
      setRecallError(err instanceof Error ? err.message : String(err));
    } finally {
      setRecalling(false);
    }
  }, []);
  const activePlan = useMemo(() => {
    const latestTurn = visibleTurns[visibleTurns.length - 1];
    if (!latestTurn || !detail) return null;
    const nodes = collectTurnNodes(latestTurn.items, detail).filter((n) => !isSystemNodeId(n.nodeId));
    if (nodes.length <= 1) return null;
    // An editable plan uses the same progress bar during execution. Once it has
    // settled, the transcript and the execution view own its history.
    if (detail.workflowRound === latestTurn.round && nodes.some(node => node.planSource === "agent")
      && (detail.finished || !["running", "queued", "waiting_input"].includes(task.status))) return null;
    const planItem = latestTurn.items.find((it): it is Extract<TimelineItem, { kind: "plan" }> => it.kind === "plan");
    return {
      round: latestTurn.round,
      nodes,
      goal: planItem?.plan.goalSummary?.trim() || undefined
    };
  }, [visibleTurns, detail, task.status]);
  const visibleTurnCount = visibleTurns.length;
  const inlineComputerApprovals = useMemo(() => {
    const ids = new Set<string>();
    for (const turn of visibleTurns) for (const item of turn.items) {
      if (item.kind === "approval" && !item.resolved && !item.expired && item.approval.actionType.startsWith("computer.")
        && pendingIds.has(item.approval.approvalId)) ids.add(item.approval.approvalId);
    }
    return ids;
  }, [visibleTurns, pendingIds]);
  const jump = useJumpToLatest({
    ref: scrollRef,
    count: visibleTurnCount + (detail?.items?.length ?? 0),
    resetKey: task.id,
    autoFollow: false,
    enabled: true
  });
  const allAttachmentIds = useMemo(
    () => [...new Set(turns.flatMap((t) => t.attachmentIds))],
    [turns]
  );
  const attachmentPreviews = useAttachmentPreviews(allAttachmentIds);
  const [artifactSnapshot, setArtifactSnapshot] = useState<{ taskId: string; files: (AttachmentDisplay & { round?: number })[] }>();
  useEffect(() => {
    if (!detail?.loaded) return;
    let active = true;
    void daemonRpc.request<{ artifacts: (AttachmentDisplay & { round?: number })[] }>("task.artifacts", { taskId: task.id })
      .then((reply) => {
        if (active && Array.isArray(reply?.artifacts)) setArtifactSnapshot({ taskId: task.id, files: reply.artifacts });
      }).catch(() => undefined);
    return () => { active = false; };
  }, [task.id, task.round, task.status, task.updatedAt, detail?.loaded]);
  // 只在产物条目真正变化时重算：字符串 key 是原始值，流式期间保持不变，下游 memo 才不会被新数组打断
  const liveArtifactKey = useMemo(
    () => (detail?.items ?? []).flatMap((item) => item.kind === "artifact" ? [item.artifact.id] : []).join("|"),
    [detail?.items]
  );
  const fallbackArtifacts = useMemo(() => {
    if (artifactSnapshot?.taskId !== task.id) return [];
    const live = new Set(liveArtifactKey ? liveArtifactKey.split("|") : []);
    return artifactSnapshot.files.filter((file) => !live.has(file.id));
  }, [artifactSnapshot, task.id, liveArtifactKey]);

  // 每轮只把本轮相关的 detail 切片与稳定视图交给 TurnSection：流式期间未变化的轮次拿到同一个对象引用
  const turnViewCacheRef = useRef(new Map<string, TurnView>());
  const turnViews = useMemo(() => {
    const cache = turnViewCacheRef.current;
    const next = new Map<string, TurnView>();
    if (detail) {
      const rounds = new Set(visibleTurns.map((turn) => turn.round));
      const lastKey = visibleTurns[visibleTurns.length - 1]?.key;
      for (const turn of visibleTurns) {
        next.set(turn.key, stabilizeTurnView(
          cache.get(turn.key), turn, detail, rounds, turn.key === lastKey, fallbackArtifacts, attachmentPreviews
        ));
      }
    }
    turnViewCacheRef.current = next;
    return next;
  }, [visibleTurns, detail, fallbackArtifacts, attachmentPreviews]);

  const activeWorkStats = useMemo(() => {
    const nodes = Object.values(detail?.nodes ?? {}).filter((n) => !isSystemNodeId(n.nodeId));
    const round = nodes.reduce((last, node) => Math.max(last, nodeRoundOf(node.nodeId)), task.round ?? 1);
    const workNodes = nodes.filter(node => nodeRoundOf(node.nodeId) === round);
    const agents = new Set(workNodes.map((n) => n.expertId || "default-agent"));
    return { nodeCount: workNodes.length, agentCount: agents.size };
  }, [detail?.nodes, task.round]);

  const stableOpenExecution = useStableCallback(onOpenExecution);
  const openVisualForNode = useCallback((nodeId?: string) => stableOpenExecution(nodeId), [stableOpenExecution]);
  // 传给 TurnSection 的回调统一用稳定的包装函数，父组件每次渲染的新闭包不会打断子组件 memo
  const stableResolve = useStableCallback(onResolve);
  const stableOpenChanges = useStableCallback(onOpenChanges);
  const stableEditPrompt = useStableCallback(onEditPrompt);
  const stableSendFollowUp = useStableCallback(onSendFollowUp);
  const stableFillFollowUp = useStableCallback(onFillFollowUp);
  const workflow = activeWorkflow(task, detail)?.control;
  const failedStep = workflow?.retryable[0];
  const attention = !pendingApprovals.length && onOpenExecution && (failedStep || workflow?.paused);

  // Jumping to an approval must never choose a response or grant access.
  const inspectStatus = () => {
    const thread = scrollRef.current?.closest(".oc-task");
    const decision = thread?.querySelector<HTMLElement>(".oc-task-activity .oc-decision");
    const review = pendingApprovals.length || task.status === "waiting_input";
    const target = review ? decision ?? thread?.querySelector<HTMLElement>("[data-pending-review]")
      : task.status === "failed" ? thread?.querySelector<HTMLElement>("[data-last-failure]") : null;
    if (!target) {
      jump.jumpToLatest(window.matchMedia("(prefers-reduced-motion: reduce)").matches || document.documentElement.dataset.reduceMotion === "true" ? "auto" : "smooth");
      return;
    }
    target.querySelector<HTMLButtonElement>("[data-decision-toggle][aria-expanded=false]")?.click();
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest" });
  };

  useEffect(() => {
    if (!props.onInspected || !detail?.loaded) return;
    inspectStatus();
    props.onInspected();
  }, [props.onInspected, detail?.loaded]);

  return (
    <div className="oc-task @container/thread flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
      <DesktopToolbar>
        {onBack && <button type="button" className="oc-button oc-button--icon"
          title={backLabel || "返回群聊"} aria-label={backLabel || "返回群聊"} onClick={onBack}>
          <ArrowLeft size={16} aria-hidden />
        </button>}
        <h1 className="oc-thread-heading" data-tauri-drag-region>
          <ThreadActions key={task.id} taskId={task.id} localLastSeq={detail?.lastSeq ?? 0}
            title={displayTaskTitle(task)} project={baseName(task.workspacePath)} branch={task.branchName}
            metadata={[new Date(task.createdAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }),
              task.modelName, sourceLabel].filter(Boolean).join("  ·  ")}
            changes={fileStats.length ? { count: fileStats.length, additions: totalAdditions, deletions: totalDeletions, open: () => onOpenChanges() } : undefined}
            showMemory={!task.workerId} memoryDisabled={props.memoryDisabled}
            onRefresh={onRefresh} onOpenWeb={onOpenWeb} />
        </h1>
        {attention ? (
          <button type="button" className={`shrink-0 text-xs hover:underline ${failedStep ? "text-red" : "text-blue"}`}
            onClick={() => openVisualForNode(failedStep)}>{failedStep ? "等待处理" : "已暂停"}</button>
        ) : <TaskState status={taskFeedbackState(task, pendingApprovals.length > 0)} onInspect={inspectStatus} />}
        <button type="button" className="oc-button oc-button--icon oc-execution-trigger" data-execution-trigger={task.id}
          onClick={onToggleExecution} aria-label="执行视图" aria-expanded={executionOpen}
          title={executionOpen ? "收起执行视图" : activeWorkStats.nodeCount
            ? `执行视图 · ${activeWorkStats.nodeCount} 步 · ${activeWorkStats.agentCount} 个智能体` : "展开执行视图"}>
          <Network size={17} aria-hidden />
        </button>
        {toolbar}
      </DesktopToolbar>

      <div className="oc-thread-body relative flex min-h-0 flex-1 overflow-hidden">
          <div
            className="oc-thread-scroll min-h-0 flex-1 overflow-y-auto"
            ref={scrollRef}
            onScroll={handleScroll}
          >
            <div
              className={`${chatScrollColumn(narrowChat)} oc-thread-messages flex flex-col gap-6 px-5 transition-[max-width] duration-200`}
            >
              {detail?.historyPruned && (
                <div className="text-center text-xs text-fg-faint">早期执行记录已清理，以下为保留的记录。</div>
              )}
              {visibleTurns.map((turn, idx) => {
                const view = turnViews.get(turn.key);
                return (
                  <TurnSection
                    key={`${task.id}_${turn.key}`}
                    turn={view?.turn ?? turn}
                    isFirstTurn={idx === 0}
                    isLastTurn={idx === visibleTurns.length - 1}
                    task={task}
                    detail={view?.detail ?? detail}
                    swarm={view?.swarm}
                    expertName={expertName}
                    pendingIds={pendingIds}
                    approvalBusy={approvalBusy}
                    fileStats={fileStats}
                    attachmentPreviews={view?.attachmentPreviews ?? attachmentPreviews}
                    fallbackArtifacts={view?.artifacts ?? EMPTY_ARTIFACTS}
                    onPreviewImage={setLightboxImage}
                    onEditPrompt={mutable && task.status !== "queued" && task.status !== "running" && onEditPrompt ? stableEditPrompt : undefined}
                    onRecallTurn={mutable ? recallTurn : undefined}
                    onResolve={stableResolve}
                    onOpenChanges={stableOpenChanges}
                    onOpenVisual={openVisualForNode}
                    onSendFollowUp={onSendFollowUp ? stableSendFollowUp : undefined}
                    onFillFollowUp={onFillFollowUp ? stableFillFollowUp : undefined}
                    followUpDisabled={followUpDisabled}
                  />
                );
              })}
              {/* 仅在对话完成后，在对话流末尾自然展示本次对话的修改文件汇总（去边框轻色块） */}
              {isTaskFinished && fileStats.length > 0 && (
                <EditedFilesSummaryCard
                  files={fileStats}
                  totalAdditions={totalAdditions}
                  totalDeletions={totalDeletions}
                  onOpenChanges={onOpenChanges}
                  onDiscard={onDiscardWorktree}
                />
              )}
            </div>
          </div>
          {executionPanel}
          <ComputerUseMiniWindow key={task.id} tasks={[task]} openNonce={computerWindowNonce} inlineApprovals={inlineComputerApprovals} />
          <JumpToLatestButton
            visible={jump.visible}
            unread={jump.unread}
            onClick={() => jump.jumpToLatest()}
          />
        </div>

      <div className={`oc-task-footer ${chatScrollColumn(narrowChat)} relative z-20 flex min-h-0 flex-col px-5 pt-2 pb-4`}>
        <div className="oc-task-activity">
          {attention && (
            <div role="status" className="mb-2 flex min-w-0 items-center gap-2 rounded-xl bg-subtle px-3 py-2 text-xs">
              <Network size={14} className={failedStep ? "shrink-0 text-red" : "shrink-0 text-blue"} />
              <span className="min-w-0 flex-1 truncate">{failedStep
                ? `「${detail?.nodes[failedStep]?.title ?? "当前步骤"}」未完成，可修改后重试或结束重试`
                : "工作流已暂停，继续执行后会接着处理剩余步骤。"}</span>
              <button type="button" className="shrink-0 font-medium text-blue hover:underline"
                onClick={() => openVisualForNode(failedStep)}>{failedStep ? "处理异常" : "打开工作流"}</button>
            </div>
          )}
          {recallError && <div role="alert" className="mb-2 text-xs text-red">{recallError}</div>}
          {detail?.syncError && (
            <div role="alert" className="mb-2 text-xs text-amber">
              {detail.syncError}
              <button type="button" className="ml-2 underline" onClick={onRefresh}>重新同步</button>
            </div>
          )}
          {/* 等待处理消息栏：支持编辑排队消息、撤回、一键发送（停止当前未完成任务并立刻执行最新队列） */}
          {queuedFollowUps.length > 0 && (
            <WaitingQueueBar
              items={queuedFollowUps.map((q) => ({
                id: String(q.id),
                text: q.prompt,
                attachmentCount: q.attachmentIds?.length ?? 0,
                error: q.lastError ? `未发送 · ${q.lastError}。可切换模型后重试。` : undefined
              }))}
              onUpdate={async (id, prompt) => {
                await daemonRpc.request("task.followUp.update", { taskId: task.id, followUpId: Number(id), prompt });
              }}
              onDelete={async (id) => {
                await daemonRpc.request("task.followUp.delete", { taskId: task.id, followUpId: Number(id) });
              }}
              onSendNow={async (id) => {
                if (!id && new Set(queuedFollowUps.flatMap(item => item.attachmentIds ?? [])).size > MAX_TASK_ATTACHMENTS) {
                  throw new Error(`合并后超过 ${MAX_TASK_ATTACHMENTS} 个附件，请逐条发送`);
                }
                const item = id ? queuedFollowUps.find(q => q.id === Number(id))
                  : queuedFollowUps.length === 1 ? queuedFollowUps[0] : undefined;
                if (id && !item) throw new Error("这条追问已不在队列中，请刷新");
                await daemonRpc.request("task.followUp.sendNow", {
                  taskId: task.id, followUpId: item?.id,
                  modelChoice: item?.lastError ? retryChoice : undefined
                });
              }}
            />
          )}
          <DecisionCard
            key={task.id}
            tasks={[{ ...task, label: task.title || task.prompt }]}
            onFollowUpCommand={(cmd) => daemonRpc.request("task.followUp", { taskId: task.id, prompt: cmd })}
          />
          {/* Keep the plan next to the composer, including while a decision is pending. */}
          {activePlan && (
            <PlanChecklist
              key={`${task.id}:${activePlan.round}`}
              nodes={activePlan.nodes}
              expertName={expertName}
              onOpenNode={openVisualForNode}
              goal={activePlan.goal}
              paused={workflow?.paused}
              variant="floating"
            />
          )}
        </div>
        <div className="relative z-10 shrink-0">{composer}</div>
      </div>

      {/* 图片大图预览弹层 */}
      {lightboxImage && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-xs"
          onClick={() => setLightboxImage(null)}
        >
          <div
            className="relative flex max-h-[88vh] max-w-[88vw] flex-col overflow-hidden rounded-2xl bg-surface shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs text-fg">
              <span className="truncate font-medium">{lightboxImage.name}</span>
              <button
                type="button"
                className="flex h-6 w-6 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
                onClick={() => setLightboxImage(null)}
              >
                <X size={14} />
              </button>
            </div>
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-subtle/40 p-4">
              <img
                src={lightboxImage.dataUrl}
                alt={lightboxImage.name}
                className="max-h-[76vh] max-w-[82vw] rounded-lg object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 单轮对话视图（对齐 Claude Code / Codex 的进度呈现）：
 * - 运行中：按时间顺序平铺「思考 → 工具调用 → 正文」，多步骤任务顶部有实时打勾的计划清单，
 *   底部固定一行「✻ 正在读取 …/App.tsx… 12s」告诉用户 AI 此刻在做什么、做了多久；
 * - 完成后：过程收起为「已处理 2m 13s · 读取 5 个文件 · 运行 2 条命令 ›」，最终回答以 Markdown 直接呈现；
 * - 待人工审批卡片始终暴露在主对话流中，不被折叠。
 */
/**
 * 过程条目的稳定 key：优先用条目自带 id（nodeId / approvalId / jobId / terminal id 等），
 * 不再用数组下标——过滤、重排后 React 复用错位会使整行重建，入场动画随之重播。
 */
function timelineItemBaseKey(item: TimelineItem): string {
  switch (item.kind) {
    case "plan":
      return "plan";
    case "node":
      return `node:${item.nodeId}`;
    case "terminal":
      return `terminal:${item.id}`;
    case "guardian-review":
      return `guardian:${item.approvalId}`;
    case "approval":
      return `approval:${item.approval.approvalId}`;
    case "job":
      return `job:${item.jobId}`;
    case "follow_up":
      return `follow_up:${item.round}`;
    case "vision":
      // 图片分析没有下发 id，用附件 id 列表作为内容不变特征
      return `vision:${item.attachmentIds.join(",")}`;
    case "artifact":
      return `artifact:${item.artifact.id}`;
    case "worktree":
      return `worktree:${item.action}:${item.branch}`;
    case "finished":
      return "finished";
  }
  // 未知类型（引擎新增）退化为 kind + 序号，避免崩溃
  return String((item as { kind?: string }).kind ?? "unknown");
}

/** 同一标识重复出现时（如同一节点多次插入）补出现序号，顺序在流式追加下保持不变 */
function timelineItemKeys(items: TimelineItem[]): string[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = timelineItemBaseKey(item);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}#${n}`;
  });
}

const TurnSection = React.memo(function TurnSection({
  turn,
  isFirstTurn,
  isLastTurn,
  task,
  detail,
  swarm,
  expertName,
  pendingIds,
  approvalBusy,
  fileStats,
  attachmentPreviews,
  fallbackArtifacts,
  onPreviewImage,
  onEditPrompt,
  onRecallTurn,
  onResolve,
  onOpenChanges,
  onOpenVisual,
  onSendFollowUp,
  onFillFollowUp,
  followUpDisabled
}: {
  turn: TurnGroup;
  isFirstTurn: boolean;
  isLastTurn: boolean;
  task: TaskSummary;
  detail: TaskDetail | undefined;
  /** 本轮真正用到的临时多 Agent 协同视图；本轮没用则为空 */
  swarm?: EphemeralSwarmView;
  expertName: (id: string) => string;
  pendingIds: Set<string>;
  approvalBusy: Record<string, "approve" | "reject">;
  fileStats: FileChangeStat[];
  attachmentPreviews: Record<string, AttachmentPreview>;
  fallbackArtifacts: AttachmentDisplay[];
  onPreviewImage: (img: AttachmentPreview) => void;
  onEditPrompt?: (newPrompt: string, attachmentIds: string[], round: number) => Promise<void> | void;
  onRecallTurn?: (round: number) => void;
  onResolve: (approvalId: string, approved: boolean, feedback?: string) => void;
  onOpenChanges: (filePath?: string) => void;
  onOpenVisual: (nodeId?: string) => void;
  onSendFollowUp?: (prompt: string) => Promise<void> | void;
  onFillFollowUp?: (prompt: string) => void;
  followUpDisabled?: boolean;
}) {
  const confirmAction = useConfirmAction(JSON.stringify([task.id, turn.round, task.round, detail?.lastSeq]));
  const [manualProcessOpen, setManualProcessOpen] = useState<boolean | null>(null);
  // 过程区容器的 fadeIn 只在本轮首次出现时播一次，折叠/展开或状态切换重挂时不再重播
  const processEnter = useEnterOnce(`process:${task.id}:${turn.round}`);


  const finishItem = useMemo(
    () => [...turn.items].reverse().find((it): it is Extract<TimelineItem, { kind: "finished" }> => it.kind === "finished"),
    [turn.items]
  );

  const isRunning = isLastTurn && !finishItem && (task.status === "running" || task.status === "queued");
  const turnStatus = finishItem?.status ?? (isLastTurn ? task.status : "completed");
  const isFinished = turnStatus !== "running" && turnStatus !== "queued";

  const allNodes = useMemo(() => collectTurnNodes(turn.items, detail), [turn.items, detail]);
  const workNodes = useMemo(() => allNodes.filter((n) => !isSystemNodeId(n.nodeId)), [allNodes]);
  const multiStep = workNodes.length > 1;
  const hasSkippedFailure = workNodes.some(n => n.autoSkipped && !n.recoveredBy);
  const omitted = workNodes.filter(n => n.skippedByUser).length;
  const errorSummary = useMemo(() => turnStatus === "failed" ? failureExplanation(finishItem?.error || extractTurnError(allNodes)) : "",
    [turnStatus, finishItem, allNodes]);

  // 每个业务节点拆出「过程步骤」与「最终回答」：最后一次工具调用之后的正文即回答
  // 流式期间每 32ms 会重建 detail，但已结算节点的步骤数组不变：复用上一次的 split 对象，
  // 让下游 memo 组件（NodeActivity / ActivityLog）能真正跳过重渲染。
  const splitCacheRef = useRef(new Map<string, { processSteps: NodeStep[]; finalText: string }>());
  // map 本身也复用：值全部相同时沿用上一份 Map，ProcessItemView / NodeActivity 的 prop 才保持稳定
  const splitMapRef = useRef<Map<string, { processSteps: NodeStep[]; finalText: string }>>(new Map());
  const nodeSplits = useMemo(() => {
    const prevCache = splitCacheRef.current;
    const map = new Map<string, { processSteps: NodeStep[]; finalText: string }>();
    const daemonAnswer = getFinalAnswer(detail, turn.round);
    // 有了收口答案后，只把产出该答案的节点正文从过程里挑走；
    // 其余节点的正文仍留在过程区，避免多节点场景下只看到一份答案、其余内容彻底丢失。
    let answerSource = detail?.finalAnswers?.[turn.round]?.sourceNodeId;
    if (daemonAnswer && !answerSource) {
      const matched = workNodes.find((node) => {
        const steps = node.steps ?? [];
        const text = (splitFinalAnswer(steps).finalText || getNodeResultText(node)).trim();
        return Boolean(text) && text === daemonAnswer;
      }) ?? [...workNodes].reverse().find((node) => {
        const steps = node.steps ?? [];
        return Boolean((splitFinalAnswer(steps).finalText || getNodeResultText(node)).trim());
      });
      answerSource = matched?.nodeId;
    }
    for (const node of workNodes) {
      const steps = node.steps ?? [];
      const split = splitFinalAnswer(steps);
      const fallback = getNodeResultText(node);
      const resolved = split.finalText ? split : { processSteps: steps, finalText: fallback };
      const keepInProcess = turnStatus === "failed" || Boolean(daemonAnswer) && node.nodeId !== answerSource;
      const candidate = keepInProcess ? { processSteps: steps, finalText: resolved.finalText } : resolved;
      const cached = prevCache.get(node.nodeId);
      const reusable = cached && cached.finalText === candidate.finalText &&
        cached.processSteps.length === candidate.processSteps.length &&
        cached.processSteps.every((step, i) => step === candidate.processSteps[i]);
      map.set(node.nodeId, reusable ? cached : candidate);
    }
    splitCacheRef.current = map;
    const prevMap = splitMapRef.current;
    const stable = prevMap.size === map.size && [...map].every(([id, value]) => prevMap.get(id) === value) ? prevMap : map;
    splitMapRef.current = stable;
    return stable;
  }, [workNodes, detail, turn.round, turnStatus]);

  const finalResult = useMemo(() => {
    // A failed receipt supersedes any streamed completion claim or legacy answer.
    // The node text stays expandable in the process. Show the reason once below.
    if (turnStatus === "failed" || finishItem?.files?.outcome === "uncertain") return getFinalAnswer(detail, turn.round);
    // 优先用 daemon 收口的唯一答案（Codex 语义：一轮一份干净 Markdown，不带节点标题）
    const fromDaemon = getFinalAnswer(detail, turn.round);
    if (fromDaemon) return fromDaemon;
    // 回退（老 daemon / 历史回放）：按节点正文拼接
    const sections = workNodes
      .map((node) => ({
        title: node.title,
        content: (nodeSplits.get(node.nodeId)?.finalText ?? "").replace(/\[VERIFY_(?:PASSED|FAILED)\]/g, "").trim()
      }))
      .filter((s) => s.content);
    if (sections.length <= 1) return sections[0]?.content ?? "";
    return sections.map((s) => `### ${s.title}\n\n${s.content}`).join("\n\n");
  }, [detail, turn.round, workNodes, nodeSplits, turnStatus, finishItem?.files?.outcome]);
  // 最终答复里如果带「已生成素材」清单，同样渲染成可打开 / 可预览的卡片（落在任务工作目录）
  const { body: finalResultBody, assets: finalResultAssets } = useMemo(
    () => parseGeneratedAssets(finalResult),
    [finalResult]
  );
  const hasFailureReport = Boolean(finishItem?.failureReport && finalResultBody.trim() &&
    !["blocked", "partial", "uncertain"].includes(finishItem.files?.outcome ?? ""));

  const runningNode = useMemo(
    () => allNodes.find((n) => n.status === "running" && n.contextCompacting) ??
      allNodes.find((n) => n.status === "running" && n.modelRetry) ??
      workNodes.find((n) => n.status === "running") ?? allNodes.find((n) => n.status === "running"),
    [workNodes, allNodes]
  );
  const allSteps = useMemo(() => workNodes.flatMap((n) => n.steps ?? []), [workNodes]);

  // 本轮耗时：节点最早开始 → 最晚结束（首轮在尚无节点时回退 task.createdAt，让计时器立刻生效）
  const timing = useMemo(() => {
    let start: number | undefined;
    let end: number | undefined;
    for (const node of allNodes) {
      const s = node.startedAt ?? node.steps?.[0]?.startedAt;
      if (s !== undefined && (start === undefined || s < start)) start = s;
      const e = node.completedAt ?? node.updatedAt;
      if (e !== undefined && (end === undefined || e > end)) end = e;
    }
    if (start === undefined && isFirstTurn && task.createdAt) start = task.createdAt;
    if (end === undefined && isFinished && isLastTurn && task.updatedAt) end = task.updatedAt;
    return { start, end };
  }, [allNodes, isFirstTurn, isFinished, isLastTurn, task.createdAt, task.updatedAt]);

  const pendingApprovalItems = turn.items.filter(
    (it): it is Extract<TimelineItem, { kind: "approval" }> =>
      it.kind === "approval" && !it.resolved && !it.expired && pendingIds.has(it.approval.approvalId)
  );
  const committedWorktreeItem = [...turn.items]
    .reverse()
    .find((it): it is Extract<TimelineItem, { kind: "worktree" }> => it.kind === "worktree" && it.action === "committed");

  const processItems = turn.items.filter((it) => {
    if (it.kind === "finished" || it.kind === "follow_up" || it.kind === "vision" || it.kind === "artifact") return false;
    if (it.kind === "approval" && !it.resolved && !it.expired && pendingIds.has(it.approval.approvalId)) return false;
    if (isFinished && it === committedWorktreeItem && it.hasChanges) return false;
    return true;
  });
  // 图片分析属于结论，不做折叠；执行步骤单独折叠为一行。
  const visionItems = turn.items.filter((it): it is Extract<TimelineItem, { kind: "vision" }> => it.kind === "vision");

  // 仅当执行过程里确实有可展开的内容时才展示折叠条，避免纯文本直出回合出现空折叠区
  const hasVisibleProcess = useMemo(() => {
    if (multiStep) return true;
    for (const item of processItems) {
      if (item.kind === "terminal" || item.kind === "approval" || item.kind === "guardian-review" || item.kind === "job" || item.kind === "worktree") {
        return true;
      }
      if (item.kind === "node" && detail) {
        const node = detail.nodes[item.nodeId];
        if (!node) continue;
        if (isSystemNodeId(node.nodeId)) {
          if ((node.steps ?? []).some((s) => s.kind === "thinking" && s.text.trim())) return true;
          continue;
        }
        const procSteps = nodeSplits.get(node.nodeId)?.processSteps ?? node.steps ?? [];
        if (procSteps.length > 0 || node.phases.length > 0) return true;
        if (node.status === "failed" && node.output.trim()) return true;
      }
    }
    return false;
  }, [multiStep, processItems, detail, nodeSplits]);

  const compacting = runningNode?.contextCompacting && pendingApprovalItems.length === 0;
  const workflow = isLastTurn ? activeWorkflow(task, detail, turn.round)?.control : undefined;
  // A live plan already shows the assignments. Keep the raw step log available on request.
  const processOpen = manualProcessOpen ?? (isRunning && !multiStep);
  const lastStep = runningNode?.steps?.at(-1);
  const operation = isRunning && multiStep && !compacting && !workflow?.paused && !runningNode?.modelRetry &&
    !pendingApprovalItems.length && runningNode && !isSystemNodeId(runningNode.nodeId) &&
    lastStep?.kind === "tool" && lastStep.status === "running" && workNodes.filter(n => n.status === "running").length === 1
    ? { node: runningNode, tool: lastStep } : undefined;
  const compactProcess = Boolean(operation || (multiStep && pendingApprovalItems.some(it => isDockApproval(it.approval))));
  const liveLabel = useMemo(() => {
    if (compacting) return COMPACTING_LABEL;
    if (!detail?.loaded && isLastTurn) return "正在同步任务进展";
    if (turnStatus === "queued") return "排队中，等待执行槽位";
    if (pendingApprovalItems.length > 0) return "等待你的审批";
    if (workflow?.paused) return "工作流已暂停";
    if (workflow?.retryable.length && !runningNode) return "等待处理失败步骤";
    if (runningNode) {
      const retry = runningNode.modelRetry;
      if (retry) return `自动重试 ${retry.attempt}/${retry.limit} · ${retry.reason}`;
      if (isSystemNodeId(runningNode.nodeId)) return /summary/.test(runningNode.nodeId) ? "正在汇总结果" : "正在理解需求并规划步骤";
      const activity = describeCurrentActivity(runningNode.steps);
      return multiStep ? `${runningNode.title} · ${activity}` : activity;
    }
    return workNodes.length > 0 ? "正在推进下一步" : "正在准备任务";
  }, [compacting, detail?.loaded, isLastTurn, turnStatus, pendingApprovalItems.length, runningNode, multiStep, workNodes.length, workflow]);

  const summaryTitle = useMemo(() => {
    const span = timing.start !== undefined && timing.end !== undefined ? timing.end - timing.start : undefined;
    const d = span !== undefined && span >= 1000 ? ` ${formatDuration(span)}` : "";
    if (turnStatus === "waiting_input") return isLastTurn ? "等待你的回答" : "已提出问题";
    if (turnStatus === "failed" && (hasSkippedFailure || omitted)) return "本轮未全部完成" + (d ? " ·" + d : "");
    if (turnStatus === "failed") return `执行失败${d ? ` ·${d}` : ""}`;
    if (turnStatus === "interrupted") return `已中断${d ? ` ·${d}` : ""}`;
    if (turnStatus === "cancelled") return `已取消${d ? ` ·${d}` : ""}`;
    return `已处理${d}`;
  }, [timing, turnStatus, isLastTurn, hasSkippedFailure, omitted]);

  const summaryMeta = useMemo(() => {
    const parts: string[] = [];
    if (multiStep) parts.push(`${workNodes.filter((n) => n.status === "completed").length}/${workNodes.length} 个步骤`);
    if (omitted) parts.push("按设置跳过 " + omitted + " 步");
    const work = summarizeSteps(allSteps);
    if (work) parts.push(work);
    const retries = allNodes.reduce((sum, node) => sum + (node.retryCount ?? 0), 0);
    if (retries) parts.push(`重试 ${retries} 次`);
    return parts.join(" · ");
  }, [multiStep, workNodes, allSteps, allNodes, omitted]);

  const flowKeys = timelineItemKeys(processItems);
  const flow = detail ? (
    <div className="flex min-w-0 flex-col gap-1.5">
      {processItems.map((item, i) => (
        <ProcessItemView
          key={flowKeys[i]}
          item={item}
          node={item.kind === "node" ? detail.nodes[item.nodeId] : undefined}
          multiStep={multiStep}
          turnFinished={isFinished}
          split={item.kind === "node" ? nodeSplits.get(item.nodeId) : undefined}
          expertName={expertName}
          fileStats={fileStats}
          onOpenChanges={onOpenChanges}
          onOpenVisual={onOpenVisual}
        />
      ))}
    </div>
  ) : null;

  // 图片分析条目的稳定 key（与 visionFlow 一致，不用下标）
  const visionKeys = timelineItemKeys(visionItems);
  const visionFlow = detail && visionItems.length > 0 ? (
    <div className="flex min-w-0 flex-col gap-1.5">
      {visionItems.map((item, i) => (
        <VisionActivity key={visionKeys[i]} item={item} />
      ))}
    </div>
  ) : null;

  const turnAttachments = turn.attachmentIds.map((id) => attachmentPreviews[id]).filter((x): x is AttachmentPreview => Boolean(x));
  const turnImages = turnAttachments.filter((file) => file.dataUrl && isImageAttachment({ ...file, dataURL: file.dataUrl }));
  const turnDocuments = turnAttachments.filter((file) => !isImageAttachment({ ...file, dataURL: file.dataUrl }));
  const artifacts = Array.from(new Map([
    ...fallbackArtifacts.map((file) => [file.id, file] as const),
    ...turn.items.flatMap((item) => item.kind === "artifact" ? [[item.artifact.id, item.artifact] as const] : [])
  ]).values());
  const turnFollowUp = useMemo(() => getTurnFollowUp(detail, turn.round), [detail, turn.round]);
  const showFollowUpCard = Boolean(
    isFinished &&
    turnFollowUp &&
    turnStatus !== "waiting_input" &&
    turnStatus !== "cancelled" &&
    turnStatus !== "interrupted" &&
    !(isLastTurn && (pendingApprovalItems.length > 0 || detail?.input))
  );

  return (
    <div className="flex flex-col gap-3">
      {/* 用户消息（已上传图片缩略图 + 文本气泡，支持复制、编辑、撤回） */}
      <div className="oc-thread-prompt group/user flex flex-col items-end gap-1.5">
        {turnImages.length > 0 && (
          <div className="flex max-w-[85%] flex-wrap justify-end gap-2">
            {turnImages.map((img) => (
              <button
                key={img.id}
                type="button"
                onClick={() => onPreviewImage(img)}
                title={`点击查看大图：${img.name}`}
                className="group/img relative overflow-hidden rounded-xl bg-subtle transition-transform hover:scale-[1.02]"
              >
                <img
                  src={img.dataUrl}
                  alt={img.name}
                  className="block h-[88px] max-w-[152px] object-cover"
                />
              </button>
            ))}
          </div>
        )}
        <DocumentCards files={turnDocuments} alignEnd />
        <MessageControls text={turn.prompt} version={JSON.stringify([task.id, turn.round, task.round, detail?.lastSeq])}
          editTitle="编辑此消息并覆盖本轮"
          hint={isLastTurn ? "重新执行本轮，已改文件会保留" : "将覆盖本轮及后续对话，已改文件会保留"}
          recallTitle={isRunning ? "停止当前任务并撤回此消息" : "撤回此消息"}
          onEdit={onEditPrompt && isFinished ? async value => {
            if (!isLastTurn && !await confirmAction({ title: "重新执行这条指令？",
              description: "后续对话将被移除，已修改的文件会保留。", confirmLabel: "重新执行", tone: "warn" })) return false;
            await onEditPrompt(value, turn.attachmentIds, turn.round);
          } : undefined}
          onRecall={onRecallTurn ? () => onRecallTurn(turn.round) : undefined}>
          <div className="max-w-[85%] rounded-[18px] bg-bubble px-5 py-3.5 text-[14px] leading-[1.65] break-words whitespace-pre-wrap text-fg">
            {turn.prompt}
          </div>
        </MessageControls>
      </div>

      {/* 图片分析是结论，始终完整展示，不参与折叠 */}
      {visionFlow}

      {isRunning && !compactProcess && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <WorkingIndicator label={liveLabel} enterKey={`working:${task.id}:${turn.round}`}
            held={Boolean(workflow?.paused || (workflow?.retryable.length && !runningNode))}
            startedAt={compacting ? undefined : timing.start}
            className="min-w-[min(240px,100%)] flex-1"
            retryAt={!compacting && !pendingApprovalItems.length && runningNode?.modelRetry && runningNode.updatedAt
              ? runningNode.updatedAt + runningNode.modelRetry.delayMs : undefined}
            steps={hasVisibleProcess ? { open: processOpen, onToggle: () => setManualProcessOpen(!processOpen) } : undefined} />
          {!multiStep && swarm?.tasks.length ? (
            <button type="button" className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-blue hover:bg-hover"
              onClick={() => onOpenVisual(runningNode && !isSystemNodeId(runningNode.nodeId) ? runningNode.nodeId : undefined)}>
              <Network size={12} aria-hidden /> 执行视图
            </button>
          ) : null}
        </div>
      )}
      {isFinished && hasVisibleProcess && (
        <ProcessSummaryBar
          title={summaryTitle}
          meta={summaryMeta}
          open={processOpen}
          onToggle={() => setManualProcessOpen(!processOpen)}
          tone={turnStatus === "failed" ? "danger" : turnStatus === "cancelled" ? "muted" : "default"}
        />
      )}
      {operation && <RunningOperation {...operation} workspace={detail?.worktree?.worktreePath || task.worktreePath || task.workspacePath}
        inspect={onOpenVisual} />}
      {hasVisibleProcess && processOpen && flow && (
        <div aria-label="执行过程" className={`${processEnter} min-w-0 border-l border-line pl-3`}>
          {flow}
        </div>
      )}

      <ComputerUseRecap task={task} round={turn.round} detail={detail} />

      {/* 本轮用了临时多 Agent 协同才出现；本轮没用就不出现，历史轮次留在各自那一轮里回看 */}
      {swarm && (swarm.agents.length > 0 || swarm.tasks.length > 0) && (
        <EphemeralSwarmCard taskId={task.id} swarm={swarm} detail={detail} />
      )}

      {/* The dock handles these requests; keep the dedicated computer/plugin review UI. */}
      {pendingApprovalItems.filter(it => !isDockApproval(it.approval)).map((item) => (
        <ApprovalCard
          key={item.approval.approvalId}
          item={item}
          pending
          busy={approvalBusy[item.approval.approvalId]}
          onResolve={onResolve}
        />
      ))}

      {(artifacts.length > 0 || (isFinished && finalResult)) && (
        <AssistantReply artifacts={artifacts} body={isFinished ? finalResultBody : ""} copyText={isFinished ? finalResultBody : undefined}
          lastFailure={hasFailureReport && isLastTurn}
          shareProject={!task.groupId && !task.untrustedEvent ? task.workspacePath : undefined}
          state={turnStatus === "completed" ? "final" : "partial"}
          ariaLabel={hasFailureReport ? "未完成原因和已执行结果" : turnStatus === "completed" ? "最终回复" : turnStatus === "waiting_input" ? "等待你的回答" : "已有输出"}
          label={turnStatus === "completed" || hasFailureReport ? undefined : turnStatus === "waiting_input" ? "等待你的回答" : "已有输出"}>
          {finalResultAssets.length > 0 && (
            <GeneratedAssetCards assets={finalResultAssets} projectPath={task.workspacePath} />
          )}
        </AssistantReply>
      )}

      {turnStatus === "completed" && !finalResult && !artifacts.length && (
        <div className={META_ROW}>
          <CircleCheck size={14} className="text-green" />
          <span>任务已完成{hasVisibleProcess ? "，展开上方过程可查看执行详情" : ""}</span>
        </div>
      )}

      {finishItem?.receiptSummary && (turnStatus !== "completed" || !hasVisibleProcess || /PR |任务分支|请先核对|请人工核对|请检查/.test(finishItem.receiptSummary)) && (
        <div className="select-text break-words text-[12px] tabular-nums text-fg-muted">{finishItem.receiptSummary}</div>
      )}

      {/* 代码变更入口：紧跟最终回答（当底部已有详细汇总卡时不重复显示 WorktreeRow） */}
      {isFinished && committedWorktreeItem?.hasChanges && fileStats.length === 0 && (
        <WorktreeRow item={committedWorktreeItem} onOpenChanges={onOpenChanges} />
      )}

      {turnStatus === "failed" && !hasFailureReport && (
        <div data-last-failure={isLastTurn || undefined} tabIndex={-1} className="oc-failure-info text-[13px] leading-[1.6] text-red">
          <div className="flex items-center gap-1.5 font-medium">
            <CircleX size={14} className="shrink-0" />
            <span>{finishItem?.files?.outcome === "blocked" ? "文件交付受阻" :
              finishItem?.files?.outcome === "partial" ? "文件交付未完成" :
              finishItem?.files?.outcome === "uncertain" ? "文件写入结果待核对" :
              hasSkippedFailure ? "部分步骤未完成" : omitted ? "本轮有未执行的步骤" : "任务执行失败"}</span>
          </div>
          {errorSummary && <div className="mt-1 break-words text-xs opacity-90">{errorSummary}</div>}
        </div>
      )}

      {(turnStatus === "cancelled" || turnStatus === "interrupted") && (
        <div className={META_ROW}>
          <CircleSlash size={14} className="text-fg-faint" />
          <span>{turnStatus === "interrupted" ? "任务已中断" : "任务已取消"}</span>
        </div>
      )}

      {showFollowUpCard && turnFollowUp && (
        <StageFollowUpCard
          hasSkippedSteps={hasSkippedFailure || omitted > 0}
          followUp={turnFollowUp}
          turnStatus={turnStatus === "failed" ? "failed" : "completed"}
          interactive={isLastTurn && task.worktreeState !== "discarded"}
          disabled={followUpDisabled}
          onSend={onSendFollowUp}
          onFill={onFillFollowUp}
        />
      )}
    </div>
  );
});

/** 图片分析属于任务结论，完整展示（只做 Markdown 排版），不参与执行步骤折叠 */
function VisionActivity({ item }: { item: Extract<TimelineItem, { kind: "vision" }> }) {
  const summary = item.summary.trim();
  return (
    <div className="min-w-0 py-[3px] text-[12.5px] text-fg-muted">
      <div className="flex min-w-0 items-center gap-2">
        <ImageIcon size={13} className="shrink-0 text-fg-faint" />
        <span>已分析 {item.attachmentIds.length} 张图片</span>
      </div>
      {summary && (
        <div className="mt-1.5 rounded-xl bg-subtle/65 px-3.5 py-2.5">
          <Markdown text={summary} className="text-[12.5px] leading-[1.7] text-fg-muted" />
        </div>
      )}
    </div>
  );
}

/** 过程流中的单个时间线项 */
const ProcessItemView = React.memo(function ProcessItemView({
  item,
  node,
  multiStep,
  turnFinished,
  split,
  expertName,
  fileStats,
  onOpenChanges,
  onOpenVisual
}: {
  item: TimelineItem;
  /** 本项对应的业务节点（仅 kind=node 有值）；不再传整份 detail，避免流式刷新打断 memo */
  node?: NodeState;
  multiStep: boolean;
  turnFinished: boolean;
  /** 本节点对应的步骤拆分结果（不再传整份 nodeSplits Map，其它节点更新不打断本项 memo） */
  split?: { processSteps: NodeStep[]; finalText: string };
  expertName: (id: string) => string;
  fileStats: FileChangeStat[];
  onOpenChanges: (filePath?: string) => void;
  onOpenVisual: (nodeId?: string) => void;
}) {
  const { t } = useI18n();
  switch (item.kind) {
    case "plan":
      // 多步骤计划由顶部计划清单承载；单步骤直出不渲染“已制定计划”样板行（对齐 Codex 简洁呈现）
      return null;
    case "node": {
      if (!node) return null;
      if (isSystemNodeId(node.nodeId)) {
        // 规划 / 汇总节点只展示其思考，不展示内部 JSON 等中间产物
        const thinking = (node.steps ?? []).filter((s) => s.kind === "thinking");
        return thinking.length > 0 ? <ActivityLog steps={thinking} live={node.status === "running"} keyPrefix={node.nodeId} /> : null;
      }
      // 多步骤计划清单已列出全部待执行步骤，未开始的 pending 节点不重复渲染，避免同一批步骤上下重复两次
      if (multiStep && node.status === "pending") return null;
      if (node.skipped) return <button type="button" className="flex min-w-0 items-center gap-2 py-1 text-left text-xs text-fg-muted"
        onClick={() => onOpenVisual(node.nodeId)}>
        <CircleSlash size={13} className="shrink-0" />
        <span className="truncate">{node.title}</span>
        <span className="shrink-0">{node.skippedByUser ? "按设置跳过" : "缺少前置结果，已跳过"}</span>
      </button>;
      return (
        <NodeActivity
          node={node}
          split={split}
          multiStep={multiStep}
          turnFinished={turnFinished}
          expertName={expertName}
          fileStats={fileStats}
          onOpenChanges={onOpenChanges}
          onOpenVisual={onOpenVisual}
        />
      );
    }
    case "terminal":
      return <TerminalBlock text={item.text} defaultOpen={false} />;
    case "guardian-review":
      return <div className="flex min-w-0 items-center gap-2 py-[3px] text-[12.5px] text-fg-muted" role="status">
        {item.status === "inProgress" ? <Loader2 size={13} className="shrink-0 animate-spin" />
          : item.status === "approved" ? <ShieldCheck size={13} className="shrink-0 text-green" />
            : <ShieldAlert size={13} className="shrink-0 text-amber" />}
        <span className="shrink-0">{t(`permission.guardian.status.${item.status}`)}</span>
        <span className="min-w-0 truncate text-fg-faint" title={item.path}>{item.path}</span>
      </div>;
    case "approval":
      return (
        <div className="flex min-w-0 items-center gap-2 py-[3px] text-[12.5px] text-fg-muted" title={item.approval.actionType.startsWith("computer.") ? formatActionLabel(item.approval.actionType) : item.approval.summary}>
          {item.approved ? <ShieldCheck size={13} className="shrink-0 text-green" /> : <ShieldAlert size={13} className="shrink-0 text-red" />}
          <span className="shrink-0">{item.resolved ? (item.reviewer === "codex-guardian" ? t(item.approved ? "permission.guardian.allowed" : "permission.guardian.denied") : item.reviewer ? t("permission.approval.localReviewed") : item.approved ? "已允许" : "已拒绝") : "审批已失效"}</span>
          <span className="min-w-0 truncate text-fg-faint">{item.approval.actionType.startsWith("computer.") ? formatActionLabel(item.approval.actionType) : item.approval.summary}</span>
          {item.feedback && !item.approval.actionType.startsWith("computer.") && <span className="min-w-0 truncate text-fg-faint">· {item.feedback}</span>}
        </div>
      );
    case "job":
      return (
        <div className="flex min-w-0 items-center gap-2 py-[3px] text-[12.5px] text-fg-muted">
          <Terminal size={13} className="shrink-0 text-fg-faint" />
          <span className={`shrink-0 ${item.status === "running" ? "thread-shimmer font-medium" : ""}`}>
            {item.status === "running" ? "后台运行" : "后台任务"}
          </span>
          <code className="min-w-0 truncate rounded-[5px] bg-active px-1.5 py-[1px] font-code text-[11.5px] text-fg" title={item.command}>
            {item.command}
          </code>
          {item.status === "running" ? (
            <Loader2 size={12} className="shrink-0 animate-spin text-fg-faint" />
          ) : item.status === "completed" ? (
            <Check size={12} className="shrink-0 text-green" />
          ) : (
            <span className="shrink-0 text-[11px] text-red">{item.status}{item.exitCode !== null ? ` (${item.exitCode})` : ""}</span>
          )}
        </div>
      );
    case "vision":
      return <VisionActivity item={item} />;
    case "worktree":
      return <WorktreeRow item={item} onOpenChanges={onOpenChanges} />;
    default:
      return null;
  }
});

/** 业务节点的过程：单步骤任务直接平铺；多步骤任务每个节点一个可折叠分组 */
const NodeActivity = React.memo(function NodeActivity({
  node,
  split,
  multiStep,
  turnFinished,
  expertName,
  fileStats,
  onOpenChanges,
  onOpenVisual
}: {
  node: NodeState;
  split?: { processSteps: NodeStep[]; finalText: string };
  multiStep: boolean;
  turnFinished: boolean;
  expertName: (id: string) => string;
  fileStats: FileChangeStat[];
  onOpenChanges: (filePath?: string) => void;
  onOpenVisual: (nodeId?: string) => void;
}) {
  const live = node.status === "running" || node.status === "waiting_approval";
  const [manual, setManual] = useState<boolean | null>(null);
  const open = manual ?? (live || node.status === "failed");
  // 完成后最终回答在下方单独展示，这里只保留过程；运行中正文实时流式展示
  const steps = turnFinished ? (split?.processSteps ?? node.steps ?? []) : (node.steps ?? []);
  const legacy = steps.length === 0 && node.phases.length > 0;
  const failedFallback = steps.length === 0 && !legacy && node.status === "failed" && node.output.trim();

  const body = legacy ? (
    <div className="flex flex-col">
      {node.phases.map((phase, idx) => (
        <div key={`${phase}_${idx}`} className="flex min-w-0 items-center gap-2 py-[3px] text-[12.5px] text-fg-muted">
          <Check size={12} className="shrink-0 text-fg-faint" />
          <span className="min-w-0 truncate">{phase}</span>
        </div>
      ))}
    </div>
  ) : failedFallback ? (
    <pre className="m-0 max-h-[180px] overflow-y-auto rounded-lg bg-subtle p-2.5 font-code text-[11.5px] leading-[1.6] break-words whitespace-pre-wrap text-red">
      {node.output.trim()}
    </pre>
  ) : (
    <ActivityLog
      steps={steps}
      live={live}
      mode="codex"
      textVariant="narration"
      keyPrefix={node.nodeId}
      fileStats={fileStats}
      onOpenChanges={onOpenChanges}
    />
  );

  if (!multiStep) return body;

  const duration =
    node.startedAt && node.completedAt && node.completedAt - node.startedAt >= 1000 ? formatDuration(node.completedAt - node.startedAt) : "";
  const hasBody = steps.length > 0 || legacy || Boolean(failedFallback);
  return (
    <div className="flex min-w-0 flex-col">
      <div className="group flex min-w-0 items-center gap-2 py-[3px] text-[12.5px]">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default"
          onClick={() => setManual(!open)}
          disabled={!hasBody}
          aria-expanded={open}
        >
          <NodeStatusIcon status={node.status} />
          {node.autoSkipped && !node.recoveredBy && <span className="shrink-0 text-xs text-fg-muted">失败，已自动跳过</span>}
          <span className={`min-w-0 truncate font-medium ${live ? "text-fg" : "text-fg-muted"}`}>{node.title}</span>
          <span className="shrink-0 text-[11px] text-fg-faint">{expertName(node.expertId)}</span>
          {duration && <span className="shrink-0 text-[11px] tabular-nums text-fg-faint">{duration}</span>}
          {hasBody && (open ? <ChevronDown size={12} className="shrink-0 text-fg-faint" /> : <ChevronRight size={12} className="shrink-0 text-fg-faint" />)}
        </button>
        <button
          type="button"
          className="shrink-0 rounded px-1 text-[11px] text-fg-faint opacity-0 hover:text-fg group-hover:opacity-100"
          onClick={() => onOpenVisual(node.nodeId)}
          title="在编程视图中查看该步骤详情"
        >
          详情
        </button>
      </div>
      {open && hasBody && <div className="mt-1 pl-4">{body}</div>}
    </div>
  );
});

function WorktreeRow({
  item,
  onOpenChanges
}: {
  item: Extract<TimelineItem, { kind: "worktree" }>;
  onOpenChanges: (filePath?: string) => void;
}) {
  switch (item.action) {
    case "created":
      return (
        <div className={META_ROW} title={item.worktreePath}>
          <GitBranch size={13} className="shrink-0 text-fg-faint" />
          <span>
            已创建隔离工作树 <code className="font-code text-[11.5px]">{item.branch}</code>，变更不会影响主工作区
          </span>
        </div>
      );
    case "committed":
      return item.hasChanges ? (
        <button
          type="button"
          className="flex w-full items-center gap-2 rounded-lg bg-subtle px-3 py-2 text-left text-[12.5px] text-fg hover:bg-hover"
          onClick={() => onOpenChanges()}
        >
          <GitBranch size={14} className="shrink-0 text-fg-muted" />
          <span className="flex-1">
            变更了 {item.changedFiles} 个文件（已提交到 <code className="font-code text-[11.5px]">{item.branch}</code>）
          </span>
          <span className="shrink-0 text-[11.5px] text-fg-faint">查看变更</span>
          <ChevronRight size={13} className="shrink-0 text-fg-faint" />
        </button>
      ) : (
        <div className={META_ROW}>
          <GitBranch size={13} className="shrink-0 text-fg-faint" />
          <span>本轮未产生代码变更</span>
        </div>
      );
    case "applied":
      return (
        <div className={META_ROW}>
          <GitMerge size={13} className="shrink-0 text-green" />
          <span>已把 {item.changedFiles} 个文件的变更应用到主工作区（暂存未提交）</span>
        </div>
      );
    case "discarded":
      return (
        <div className={META_ROW}>
          <Trash2 size={13} className="shrink-0 text-fg-faint" />
          <span>已丢弃隔离工作树与分支 {item.branch}</span>
        </div>
      );
  }
}

function NodeStatusIcon({ status }: { status: NodeState["status"] }) {
  switch (status) {
    case "running":
      return <Loader2 size={13} className="shrink-0 animate-spin text-fg-muted" />;
    case "waiting_approval":
      return <ShieldAlert size={13} className="shrink-0 text-amber" />;
    case "completed":
      return <CircleCheck size={13} className="shrink-0 text-green" />;
    case "failed":
      return <CircleX size={13} className="shrink-0 text-red" />;
    default:
      return <Circle size={13} className="shrink-0 text-fg-faint" />;
  }
}

function TerminalBlock({ text, defaultOpen = false }: { text: string; defaultOpen?: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  const pinnedRef = useRef(true);
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => {
    const el = ref.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [text, open]);
  const lineCount = text.split("\n").filter((l) => l.trim()).length;
  return (
    <div className="overflow-hidden rounded-lg bg-subtle">
      <button
        type="button"
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[11.5px] text-fg-muted hover:text-fg"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <Terminal size={12} className="text-fg-faint" />
        <span>终端输出</span>
        <span className="text-fg-faint">{lineCount} 行</span>
        <span className="flex-1" />
        {open ? <ChevronDown size={12} className="text-fg-faint" /> : <ChevronRight size={12} className="text-fg-faint" />}
      </button>
      {open && (
        <pre
          className="m-0 max-h-[220px] overflow-y-auto px-3 pt-1 pb-3 font-code text-[11.5px] leading-[1.6] break-words whitespace-pre-wrap text-fg-muted"
          ref={ref}
          onScroll={() => {
            const el = ref.current;
            if (el) pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }}
        >
          {text}
        </pre>
      )}
    </div>
  );
}

export function ApprovalCard({
  item,
  pending,
  busy,
  onResolve
}: {
  item: Extract<TimelineItem, { kind: "approval" }>;
  pending: boolean;
  busy?: "approve" | "reject";
  onResolve: (approvalId: string, approved: boolean, feedback?: string) => void;
}) {
  const { approval, resolved, approved } = item;
  const { t } = useI18n();
  const [rejectingPlan, setRejectingPlan] = React.useState(false);
  const [planFeedback, setPlanFeedback] = React.useState("");
  const decisions = React.useContext(DecisionContext);
  const isResolved = resolved || item.expired || !pending;
  // The panel and composer share one confirmation flow. Only the live queue can offer a grant.
  if (!isResolved && decisions?.approvals.some(a => a.approvalId === approval.approvalId && a.taskId === approval.taskId && (canGrantConversation(a) || a.actionType === "mcp.tool"))) {
    return <div data-pending-review tabIndex={-1} className="oc-approval-inline">
      <DecisionCard approvalId={approval.approvalId} tasks={[{ id: approval.taskId, status: "waiting_approval" }]} />
    </div>;
  }
  if (approval.actionType.startsWith("computer.")) return (
    <div data-pending-review={!isResolved || undefined} tabIndex={-1} className="oc-approval oc-inline-computer">
      {isResolved ? <span className="text-xs text-fg-muted">{formatActionLabel(approval.actionType)} · {
        resolved ? (approved ? "已允许" : "已拒绝") : "审批已失效"
      }</span> : <ComputerApproval key={approval.approvalId} item={approval} />}
    </div>
  );
  const actionLabel =
    approval.actionType === "mcp.tool" ? "MCP 工具请求" :
    approval.actionType === "terminal.complete" ? "复核 CLI 本轮结果" :
    approval.actionType === "terminal.input" ? "发送终端指令" :
    approval.actionType === "fs.writeFile"
      ? "写入文件"
      : approval.actionType === "plan.review"
        ? "执行前计划审查"
        : "执行命令";
  const isMcpToolCall =
    approval.actionType === "mcp.tool" &&
    Boolean(approval.payload.toolName && approval.payload.toolName !== "initialize");
  const resolveMcpScope = (scope: "server-readonly" | "tool" | "permanent-readonly" | "permanent-tool") => {
    if (decisions?.resolve) void decisions.resolve(approval.approvalId, true, undefined, scope);
    else onResolve(approval.approvalId, true);
  };

  return (
    <div data-pending-review={!isResolved || undefined} tabIndex={-1} className={`rounded-xl p-3.5 ${isResolved ? "bg-subtle" : "oc-approval"}`}>
      <div className={`mb-1.5 flex items-center gap-2 text-[13px] font-semibold ${isResolved ? "text-fg-muted" : "text-fg"}`}>
        {isResolved ? <ShieldCheck size={15} /> : <ShieldAlert size={15} className="text-amber" />}
        <span>
          {actionLabel} · {resolved ? "已处理" : isResolved ? "审批已失效" : "等待人工审批"}
        </span>
        {resolved && (
          <span className={approved ? CHIP_GREEN : CHIP_RED}>{approved ? "已允许" : "已拒绝"}</span>
        )}
      </div>
      <div className="mb-2 text-[12.5px] leading-[1.6] break-words text-fg-muted">{approval.summary}</div>
      <ApprovalBoundary approval={approval} />
      {approval.payload.plan ? (
        <div className="mb-2 rounded-lg bg-surface/80 p-2.5">
          <div className="mb-2 text-[12px] leading-[1.6] text-fg">{approval.payload.plan.goalSummary}</div>
          <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
            {approval.payload.plan.nodes.map((node, index) => (
              <li key={node.id} className="flex items-start gap-2 text-[11.5px] leading-[1.55] text-fg-muted">
                <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-active text-[10px] text-fg">{index + 1}</span>
                <span className="min-w-0 flex-1">
                  <span className="text-fg">{node.title}</span>
                  <span className="mt-0.5 block text-fg-faint">
                    {node.expertId}{node.dependsOn.length > 0 ? ` · 依赖 ${node.dependsOn.join(", ")}` : ""}{node.isVerificationStep ? " · 验证步骤" : ""}
                  </span>
                </span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      {approval.payload.command && (
        <pre className="m-0 rounded-lg bg-surface/80 px-2.5 py-2 font-code text-[11.5px] break-all whitespace-pre-wrap text-fg">
          $ {approval.payload.command}
        </pre>
      )}
      {approval.payload.unifiedDiff && (
        <DiffView diffText={approval.payload.unifiedDiff} filePath={approval.payload.filePath} />
      )}
      {!isResolved && <ApprovalOnceNote />}
      {!isResolved && (
        <div className="oc-approval-actions mt-2.5 flex flex-wrap gap-2">
          <button
            type="button"
            className="flex items-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
            disabled={Boolean(busy)}
            onClick={() => onResolve(approval.approvalId, true)}
          >
            {busy === "approve" ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
            {approval.actionType === "terminal.complete" ? "确认并提交" : t("permission.approval.once")}
          </button>
          {isMcpToolCall && approval.payload.readOnlyMcp && (
            <button
              type="button"
              data-mcp-scope="server-readonly"
              className="flex items-center gap-1.5 rounded-full bg-subtle px-3 py-1.5 text-[12px] font-medium text-fg hover:bg-hover disabled:opacity-50"
              disabled={Boolean(busy)}
              onClick={() => resolveMcpScope("server-readonly")}
            >
              本任务允许该服务只读
            </button>
          )}
          {isMcpToolCall && (
            <button
              type="button"
              data-mcp-scope="tool"
              className="flex items-center gap-1.5 rounded-full bg-subtle px-3 py-1.5 text-[12px] font-medium text-fg hover:bg-hover disabled:opacity-50"
              disabled={Boolean(busy)}
              onClick={() => resolveMcpScope("tool")}
            >
              本任务允许该工具
            </button>
          )}
          <button
            type="button"
            className="flex items-center gap-1.5 rounded-full bg-red-bg px-3.5 py-1.5 text-[12.5px] font-medium text-red hover:opacity-85 disabled:opacity-50"
            disabled={Boolean(busy)}
            onClick={() => {
              if (approval.actionType === "plan.review") {
                setRejectingPlan(true);
                return;
              }
              onResolve(approval.approvalId, false);
            }}
          >
            {busy === "reject" ? <Loader2 size={13} className="animate-spin" /> : <X size={13} />}
            {approval.actionType === "terminal.complete" ? "保留草稿" : "拒绝"}
          </button>
        </div>
      )}
      {!isResolved && rejectingPlan ? (
        <div className="mt-2 flex flex-col gap-2">
          <textarea
            className="oc-field min-h-[64px] w-full resize-y rounded-lg px-2.5 py-2 text-[12px] text-fg"
            value={planFeedback}
            onChange={(event) => setPlanFeedback(event.target.value)}
            placeholder="说明计划需要如何调整（必填）"
            autoFocus
          />
          <div className="flex gap-2">
            <button type="button" className="btn" onClick={() => setRejectingPlan(false)}>返回</button>
            <button
              type="button"
              className="rounded-full bg-red px-3.5 py-1.5 text-[12.5px] font-medium text-white disabled:opacity-40"
              disabled={!planFeedback.trim() || Boolean(busy)}
              onClick={() => onResolve(approval.approvalId, false, planFeedback.trim())}
            >
              确认驳回计划
            </button>
          </div>
        </div>
      ) : null}
      {isResolved && item.feedback ? (
        <div className="mt-2 rounded-lg bg-surface px-2.5 py-2 text-[11.5px] leading-[1.6] text-fg-muted">
          审阅意见：{item.feedback}
        </div>
      ) : null}
    </div>
  );
}

/** 拆分文件路径为目录前缀与高亮文件名 */
function splitDirAndFile(filePath: string): { dir: string; file: string } {
  const norm = filePath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return { dir: "", file: norm };
  return { dir: norm.slice(0, idx + 1), file: norm.slice(idx + 1) };
}

/** Codex 风格底部「已编辑 N 个文件」汇总卡：点击头部或卡片查看总变更，点击任意文件直达右侧对应 Diff */
function EditedFilesSummaryCard({
  files,
  totalAdditions,
  totalDeletions,
  onOpenChanges,
  onDiscard
}: {
  files: FileChangeStat[];
  totalAdditions: number;
  totalDeletions: number;
  onOpenChanges: (filePath?: string) => void;
  onDiscard?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const DEFAULT_VISIBLE = 3;
  const visible = expanded ? files : files.slice(0, DEFAULT_VISIBLE);
  const hiddenCount = Math.max(0, files.length - DEFAULT_VISIBLE);

  return (
    <div className="mx-auto mb-2 w-full overflow-hidden rounded-2xl bg-subtle/75 p-2">
      {/* 汇总头部：点击整行直接打开右侧总变更 */}
      <div className="flex items-center gap-2.5 px-2 py-1.5">
        <button
          type="button"
          onClick={() => onOpenChanges()}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left transition-opacity hover:opacity-85"
          title="点击查看全部代码变更"
        >
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-surface text-fg-muted">
            <FileDiff size={14} />
          </span>
          <div className="min-w-0">
            <div className="text-[12.5px] font-semibold text-fg">已编辑 {files.length} 个文件</div>
            <div className="flex items-center gap-1.5 font-code text-[11px] font-medium tabular-nums">
              <ChangeCounts additions={totalAdditions} deletions={totalDeletions} />
            </div>
          </div>
        </button>
        <div className="flex shrink-0 items-center gap-1.5">
          {onDiscard && (
            <button
              type="button"
              onClick={onDiscard}
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] text-fg-muted transition-colors hover:bg-hover hover:text-fg"
              title="撤销隔离分支变更"
            >
              <span>撤销</span>
              <RotateCcw size={11.5} />
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenChanges()}
            className="rounded-full bg-surface px-3 py-1 text-[11.5px] font-medium text-fg transition-colors hover:bg-hover"
          >
            查看变更
          </button>
        </div>
      </div>

      {/* 修改文件明细行：去分割线，用行间距与 hover 色阶区分 */}
      <div className="mt-1 flex flex-col gap-0.5">
        {visible.map((f) => {
          const { dir, file } = splitDirAndFile(f.path);
          return (
            <button
              key={f.path}
              type="button"
              onClick={() => onOpenChanges(f.path)}
              title={`点击查看 ${f.path} 的代码变更`}
              className="group flex w-full items-center gap-3 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors hover:bg-hover/70"
            >
              <FileTypeIcon name={file} />
              <span className="min-w-0 flex-1 truncate font-code">
                {dir && <span className="text-fg-faint">{dir}</span>}
                <span className={`font-medium group-hover:underline ${f.status ? GIT_TEXT_CLASS[gitTone(f.status)] : "text-fg"}`}>{file}</span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-1.5 font-code text-[11.5px] font-medium tabular-nums">
                <ChangeCounts additions={f.additions} deletions={f.deletions} aligned />
              </span>
            </button>
          );
        })}
      </div>

      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 flex w-full items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium text-fg-muted transition-colors hover:bg-hover/60 hover:text-fg"
        >
          <span>{expanded ? "收起文件列表" : `再显示 ${hiddenCount} 个文件`}</span>
          <ChevronDown size={13} className={`transition-transform ${expanded ? "rotate-180" : ""}`} />
        </button>
      )}
    </div>
  );
}
