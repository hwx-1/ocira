import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleSlash,
  CircleX,
  ExternalLink,
  FileText,
  GitBranch,
  GitMerge,
  Image as ImageIcon,
  Link2,
  ListChecks,
  Loader2,
  MessageSquare,
  Network,
  PanelRight,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  X
} from "lucide-react";
import { DEFAULT_GENERAL_EXPERT_ID, type ExpertConfig } from "@myagent/protocol-sdk";
import {
  baseName,
  getNodeResultText,
  isSystemNodeId,
  type ApprovalItem,
  type NodeState,
  type NodeStep,
  type TaskDetail,
  type TaskSummary,
  type TimelineItem
} from "../lib/workspace-types";
import { DiffView } from "./DiffView";
import { TaskCloudHistory } from "./TaskCloudHistory";
import { AgentVisualBoard } from "./visual/AgentVisualBoard";
import { EphemeralSwarmCard } from "./EphemeralSwarmCard";
import { ActivityLog } from "./thread/ActivityLog";
import { LiveActivityDock } from "./thread/LiveActivityDock";
import { CopyButton, Markdown } from "./thread/Markdown";
import { PlanChecklist } from "./thread/PlanChecklist";
import { ProcessSummaryBar, WorkingIndicator } from "./thread/ThreadPrimitives";
import {
  classifyToolLabel,
  describeCurrentActivity,
  formatDuration,
  shortenTarget,
  splitFinalAnswer,
  summarizeSteps
} from "./thread/activity-model";

interface TaskThreadProps {
  task: TaskSummary;
  detail: TaskDetail | undefined;
  experts: ExpertConfig[];
  pendingApprovals: ApprovalItem[];
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean, feedback?: string) => void;
  onRefresh: () => void;
  onOpenWeb: () => void;
  changesOpen: boolean;
  onToggleChanges: () => void;
  onOpenChanges: () => void;
  onOpenComputerWindow?: () => void;
  composer: React.ReactNode;
}

interface TurnGroup {
  key: string;
  prompt: string;
  items: TimelineItem[];
}

const ICON_BTN =
  "flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40";
const CHIP = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";
const CHIP_GRAY = `${CHIP} bg-active text-fg-muted`;
const CHIP_GREEN = `${CHIP} bg-green-bg text-green`;
const CHIP_RED = `${CHIP} bg-red-bg text-red`;
const META_ROW = "flex items-center gap-1.5 py-0.5 text-xs text-fg-faint";

/** 按首轮 + 每次 follow_up 将时间线切分为多轮对话回合 */
function groupTimelineTurns(initialPrompt: string, items: TimelineItem[]): TurnGroup[] {
  const turns: TurnGroup[] = [{ key: "round_1", prompt: initialPrompt, items: [] }];
  let current = turns[0];
  let roundIdx = 1;
  for (const item of items) {
    if (item.kind === "follow_up") {
      roundIdx += 1;
      current = { key: `round_${item.round || roundIdx}_${turns.length}`, prompt: item.prompt, items: [] };
      turns.push(current);
    } else {
      current.items.push(item);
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

/** Codex / Claude 式任务线程：顶部标题栏 + 时间序过程流与 Markdown 答案 + 底部输入框 */
export function TaskThread(props: TaskThreadProps) {
  const { task, detail, experts, pendingApprovals, approvalBusy, onResolve, onRefresh, onOpenWeb, changesOpen, onToggleChanges, onOpenChanges, onOpenComputerWindow, composer } = props;

  const [threadMode, setThreadMode] = useState<"chat" | "visual">("chat");
  const [focusNodeRequest, setFocusNodeRequest] = useState<{ nodeId: string; nonce: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [detail]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    pinnedRef.current = true;
    setFocusNodeRequest(null);
  }, [task.id]);

  const pendingIds = useMemo(() => new Set(pendingApprovals.map((a) => a.approvalId)), [pendingApprovals]);
  const expertName = (id: string) =>
    id === DEFAULT_GENERAL_EXPERT_ID ? "通用助手" : (experts.find((e) => e.id === id)?.name ?? id);
  const turns = useMemo(() => groupTimelineTurns(task.prompt, detail?.items ?? []), [task.prompt, detail?.items]);

  const activeWorkStats = useMemo(() => {
    const workNodes = Object.values(detail?.nodes ?? {}).filter((n) => !isSystemNodeId(n.nodeId));
    const agents = new Set(workNodes.map((n) => n.expertId || "default-agent"));
    const isTaskActive = task.status === "running" || task.status === "queued";
    const running = isTaskActive
      ? workNodes.filter((n) => n.status === "running" || n.status === "waiting_approval").length
      : 0;
    return { nodeCount: workNodes.length, agentCount: agents.size, running };
  }, [detail?.nodes, task.status]);

  const openVisualForNode = (nodeId?: string) => {
    setThreadMode("visual");
    if (nodeId) {
      setFocusNodeRequest({ nodeId, nonce: Date.now() });
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
      <header className="flex h-[46px] shrink-0 items-center gap-2 px-3.5">
        <span className="min-w-0 truncate text-[13px] font-semibold text-fg" title={task.prompt}>
          {task.prompt}
        </span>
        <span className="min-w-0 truncate text-xs text-fg-faint">{baseName(task.workspacePath)}</span>
        {task.modelName && (
          <span
            className={`${CHIP_GRAY} max-w-[168px] overflow-hidden text-ellipsis`}
            title={
              task.modelSource === "official"
                ? "本轮使用官方模型"
                : task.modelSource === "local"
                  ? "本轮使用本机导入模型"
                  : "本轮使用自带 Key"
            }
          >
            {task.modelName}
          </span>
        )}
        {task.isolation === "worktree" && task.branchName && (
          <span className={CHIP_GRAY} title={`隔离分支: ${task.branchName}`}>
            <GitBranch size={10} />
            {task.branchName}
          </span>
        )}
        {task.status === "running" && (
          <span className={CHIP_GRAY}>
            <Loader2 size={10} className="animate-spin" />
            执行中
          </span>
        )}
        {task.status === "queued" && <span className={CHIP_GRAY}>排队中</span>}
        <TaskCloudHistory taskId={task.id} localLastSeq={detail?.lastSeq ?? 0} />
        <div className="flex-1" />
        {/* 对话流 / 编程视图 切换 */}
        <div className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-subtle p-0.5 text-[11.5px]">
          <button
            type="button"
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
              threadMode === "chat" ? "bg-surface font-medium text-fg" : "text-fg-muted hover:text-fg"
            }`}
            onClick={() => setThreadMode("chat")}
            title="对话流视图"
          >
            <MessageSquare size={11} />
            <span>对话</span>
          </button>
          <button
            type="button"
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
              threadMode === "visual" ? "bg-surface font-medium text-fg" : "text-fg-muted hover:text-fg"
            }`}
            onClick={() => setThreadMode("visual")}
            title="多 Agent 编程视图：查看任务认领、实时进度与详情"
          >
            <Network size={11} />
            <span>编程视图</span>
            {activeWorkStats.nodeCount > 0 && (
              <span
                className={`ml-0.5 rounded-full px-1.5 text-[10px] tabular-nums ${
                  activeWorkStats.running > 0 ? "bg-blue/15 text-blue" : "bg-active text-fg-muted"
                }`}
              >
                {activeWorkStats.agentCount > 1 ? `${activeWorkStats.agentCount}A` : activeWorkStats.nodeCount}
              </span>
            )}
          </button>
        </div>
        <button type="button" className={ICON_BTN} onClick={onRefresh} title="刷新任务事件">
          <RotateCw size={14} />
        </button>
        <button type="button" className={ICON_BTN} onClick={onOpenWeb} title="打开 Web 完整工作台">
          <ExternalLink size={14} />
        </button>
        <button
          type="button"
          className={`${ICON_BTN} ${changesOpen ? "bg-active text-fg" : ""}`}
          onClick={onToggleChanges}
          title={changesOpen ? "收起右侧工作面板" : "打开右侧工作面板"}
        >
          <PanelRight size={14} />
        </button>
      </header>

      {threadMode === "visual" ? (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <AgentVisualBoard
            task={task}
            detail={detail}
            experts={experts}
            pendingApprovals={pendingApprovals}
            approvalBusy={approvalBusy}
            onResolve={onResolve}
            onOpenChanges={onOpenChanges}
            onOpenComputerWindow={onOpenComputerWindow}
            focusNodeRequest={focusNodeRequest}
          />
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <div className="min-h-0 flex-1 overflow-y-auto" ref={scrollRef} onScroll={handleScroll}>
            <div className="mx-auto flex w-full max-w-[760px] flex-col gap-6 px-6 pt-6 pb-8 max-[980px]:px-3.5">
              {turns.map((turn, idx) => (
                <TurnSection
                  key={`${task.id}_${turn.key}`}
                  turn={turn}
                  isFirstTurn={idx === 0}
                  isLastTurn={idx === turns.length - 1}
                  task={task}
                  detail={detail}
                  expertName={expertName}
                  pendingIds={pendingIds}
                  approvalBusy={approvalBusy}
                  onResolve={onResolve}
                  onOpenChanges={onOpenChanges}
                  onOpenVisual={openVisualForNode}
                />
              ))}
              {detail?.swarm && (detail.swarm.agents.length > 0 || detail.swarm.tasks.length > 0) && (
                <EphemeralSwarmCard swarm={detail.swarm} />
              )}
            </div>
          </div>

          {/* Codex 风格右上角浮动上下文卡片（右侧工作面板收起且宽屏时展示「更改 / 来源」） */}
          {!changesOpen && (
            <CodexContextCard
              task={task}
              detail={detail}
              onOpenChanges={onOpenChanges}
              onOpenVisual={() => openVisualForNode()}
            />
          )}
        </div>
      )}

      <div className="shrink-0 px-6 pt-2 pb-4 max-[980px]:px-3.5">
        <LiveActivityDock
          task={task}
          detail={detail}
          onOpenChanges={onOpenChanges}
          onOpenVisual={openVisualForNode}
        />
        <div className="relative z-10">{composer}</div>
      </div>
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
function TurnSection({
  turn,
  isFirstTurn,
  isLastTurn,
  task,
  detail,
  expertName,
  pendingIds,
  approvalBusy,
  onResolve,
  onOpenChanges,
  onOpenVisual
}: {
  turn: TurnGroup;
  isFirstTurn: boolean;
  isLastTurn: boolean;
  task: TaskSummary;
  detail: TaskDetail | undefined;
  expertName: (id: string) => string;
  pendingIds: Set<string>;
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean, feedback?: string) => void;
  onOpenChanges: () => void;
  onOpenVisual: (nodeId?: string) => void;
}) {
  const [manualProcessOpen, setManualProcessOpen] = useState<boolean | null>(null);

  const finishItem = useMemo(
    () => [...turn.items].reverse().find((it): it is Extract<TimelineItem, { kind: "finished" }> => it.kind === "finished"),
    [turn.items]
  );

  const isRunning = isLastTurn && !finishItem && (task.status === "running" || task.status === "queued");
  const turnStatus: "running" | "queued" | "completed" | "failed" | "cancelled" = finishItem
    ? finishItem.status
    : isLastTurn
      ? task.status === "queued"
        ? "queued"
        : task.status === "running"
          ? "running"
          : task.status === "completed"
            ? "completed"
            : task.status === "cancelled"
              ? "cancelled"
              : "failed"
      : "completed";
  const isFinished = turnStatus === "completed" || turnStatus === "failed" || turnStatus === "cancelled";

  const allNodes = useMemo(() => collectTurnNodes(turn.items, detail), [turn.items, detail]);
  const workNodes = useMemo(() => allNodes.filter((n) => !isSystemNodeId(n.nodeId)), [allNodes]);
  const multiStep = workNodes.length > 1;
  const errorSummary = useMemo(() => (turnStatus === "failed" ? extractTurnError(allNodes) : ""), [turnStatus, allNodes]);

  // 每个业务节点拆出「过程步骤」与「最终回答」：最后一次工具调用之后的正文即回答
  const nodeSplits = useMemo(() => {
    const map = new Map<string, { processSteps: NodeStep[]; finalText: string }>();
    for (const node of workNodes) {
      const steps = node.steps ?? [];
      const split = splitFinalAnswer(steps);
      const fallback = getNodeResultText(node);
      map.set(node.nodeId, split.finalText ? split : { processSteps: steps, finalText: fallback });
    }
    return map;
  }, [workNodes]);

  const finalResult = useMemo(() => {
    const sections = workNodes
      .map((node) => ({
        title: node.title,
        content: (nodeSplits.get(node.nodeId)?.finalText ?? "").replace(/\[VERIFY_(?:PASSED|FAILED)\]/g, "").trim()
      }))
      .filter((s) => s.content);
    if (sections.length <= 1) return sections[0]?.content ?? "";
    return sections.map((s) => `### ${s.title}\n\n${s.content}`).join("\n\n");
  }, [workNodes, nodeSplits]);

  const runningNode = useMemo(
    () => workNodes.find((n) => n.status === "running") ?? allNodes.find((n) => n.status === "running"),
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
      it.kind === "approval" && !it.resolved && pendingIds.has(it.approval.approvalId)
  );
  const committedWorktreeItem = [...turn.items]
    .reverse()
    .find((it): it is Extract<TimelineItem, { kind: "worktree" }> => it.kind === "worktree" && it.action === "committed");

  const processItems = turn.items.filter((it) => {
    if (it.kind === "finished" || it.kind === "follow_up") return false;
    if (it.kind === "approval" && !it.resolved && pendingIds.has(it.approval.approvalId)) return false;
    if (isFinished && it === committedWorktreeItem && it.hasChanges) return false;
    return true;
  });
  const planItem = processItems.find((it): it is Extract<TimelineItem, { kind: "plan" }> => it.kind === "plan");

  // 仅当过程里确实有可展开的内容时才展示折叠条，避免纯文本直出回合出现空折叠区
  const hasVisibleProcess = useMemo(() => {
    if (multiStep) return true;
    for (const item of processItems) {
      if (item.kind === "terminal" || item.kind === "approval" || item.kind === "job" || item.kind === "vision" || item.kind === "worktree") {
        return true;
      }
      if (item.kind === "plan" && item.plan.goalSummary.trim()) return true;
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

  const hasInterleavedNarration = useMemo(
    () =>
      !multiStep &&
      workNodes.some((n) =>
        (nodeSplits.get(n.nodeId)?.processSteps ?? []).some((s) => s.kind === "text" && s.text.trim().length > 0)
      ),
    [multiStep, workNodes, nodeSplits]
  );

  const processOpen = manualProcessOpen ?? (!isFinished || hasInterleavedNarration);

  const liveLabel = useMemo(() => {
    if (!detail?.loaded && isLastTurn) return "正在同步任务进展";
    if (turnStatus === "queued") return "排队中，等待执行槽位";
    if (pendingApprovalItems.length > 0) return "等待你的审批";
    if (runningNode) {
      if (isSystemNodeId(runningNode.nodeId)) return /summary/.test(runningNode.nodeId) ? "正在汇总结果" : "正在理解需求并规划步骤";
      const activity = describeCurrentActivity(runningNode.steps);
      return multiStep ? `${runningNode.title} · ${activity}` : activity;
    }
    return workNodes.length > 0 ? "正在推进下一步" : "正在思考";
  }, [detail?.loaded, isLastTurn, turnStatus, pendingApprovalItems.length, runningNode, multiStep, workNodes.length]);

  const summaryTitle = useMemo(() => {
    const span = timing.start !== undefined && timing.end !== undefined ? timing.end - timing.start : undefined;
    const d = span !== undefined && span >= 1000 ? ` ${formatDuration(span)}` : "";
    if (turnStatus === "failed") return `执行失败${d ? ` ·${d}` : ""}`;
    if (turnStatus === "cancelled") return `已取消${d ? ` ·${d}` : ""}`;
    return `已处理${d}`;
  }, [timing, turnStatus]);

  const summaryMeta = useMemo(() => {
    const parts: string[] = [];
    if (multiStep) parts.push(`${workNodes.filter((n) => n.status === "completed").length}/${workNodes.length} 个步骤`);
    const work = summarizeSteps(allSteps);
    if (work) parts.push(work);
    return parts.join(" · ");
  }, [multiStep, workNodes, allSteps]);

  const flow = detail ? (
    <div className="flex min-w-0 flex-col gap-1.5">
      {multiStep && (
        <PlanChecklist nodes={workNodes} expertName={expertName} onOpenNode={(id) => onOpenVisual(id)} goal={planItem?.plan.goalSummary} />
      )}
      {processItems.map((item, i) => (
        <ProcessItemView
          key={i}
          item={item}
          detail={detail}
          multiStep={multiStep}
          turnFinished={isFinished}
          nodeSplits={nodeSplits}
          expertName={expertName}
          onOpenChanges={onOpenChanges}
          onOpenVisual={onOpenVisual}
        />
      ))}
    </div>
  ) : null;

  return (
    <div className="flex flex-col gap-3">
      {/* 用户消息气泡 */}
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-[18px] bg-bubble px-4 py-2.5 text-[13.5px] leading-[1.65] break-words whitespace-pre-wrap text-fg">
          {turn.prompt}
        </div>
      </div>

      {/* 运行中：过程实时平铺 */}
      {!isFinished && flow}

      {/* 完成后：有阶段性叙事时按 Codex 样式直接平铺交错流；纯工具过程收起为一行摘要 */}
      {isFinished && hasVisibleProcess && (
        <div className="flex min-w-0 flex-col gap-2">
          {!hasInterleavedNarration && (
            <ProcessSummaryBar
              title={summaryTitle}
              meta={summaryMeta}
              open={processOpen}
              onToggle={() => setManualProcessOpen(!processOpen)}
              tone={turnStatus === "failed" ? "danger" : turnStatus === "cancelled" ? "muted" : "default"}
            />
          )}
          {processOpen && <div className="thread-enter pb-1">{flow}</div>}
        </div>
      )}

      {/* 待人工审批卡片：始终暴露在主对话流中 */}
      {pendingApprovalItems.map((item) => (
        <ApprovalCard
          key={item.approval.approvalId}
          item={item}
          pending
          busy={approvalBusy[item.approval.approvalId]}
          onResolve={onResolve}
        />
      ))}

      {/* 底部实时状态行 */}
      {isRunning && <WorkingIndicator label={liveLabel} startedAt={timing.start} />}

      {/* 最终回答 */}
      {isFinished && finalResult && (
        <div className="group/answer flex flex-col gap-1.5">
          <div className="text-[13.5px] leading-[1.75] text-fg">
            <Markdown text={finalResult} />
          </div>
          <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover/answer:opacity-100 focus-within:opacity-100">
            <CopyButton text={finalResult} className="h-6 px-1.5" />
          </div>
        </div>
      )}

      {turnStatus === "completed" && !finalResult && (
        <div className={META_ROW}>
          <CircleCheck size={14} className="text-green" />
          <span>任务已完成{hasVisibleProcess ? "，展开上方过程可查看执行详情" : ""}</span>
        </div>
      )}

      {/* 代码变更入口：紧跟最终回答 */}
      {isFinished && committedWorktreeItem?.hasChanges && (
        <WorktreeRow item={committedWorktreeItem} onOpenChanges={onOpenChanges} />
      )}

      {turnStatus === "failed" && (
        <div className="rounded-xl border border-red/30 bg-red-bg px-3.5 py-2.5 text-[12.5px] leading-[1.6] text-red">
          <div className="flex items-center gap-1.5 font-medium">
            <CircleX size={14} className="shrink-0" />
            <span>任务执行失败</span>
          </div>
          {errorSummary && <div className="mt-1 break-words text-xs opacity-90">{errorSummary}</div>}
        </div>
      )}

      {turnStatus === "cancelled" && (
        <div className={META_ROW}>
          <CircleSlash size={14} className="text-fg-faint" />
          <span>任务已取消</span>
        </div>
      )}
    </div>
  );
}

/** 过程流中的单个时间线项 */
function ProcessItemView({
  item,
  detail,
  multiStep,
  turnFinished,
  nodeSplits,
  expertName,
  onOpenChanges,
  onOpenVisual
}: {
  item: TimelineItem;
  detail: TaskDetail;
  multiStep: boolean;
  turnFinished: boolean;
  nodeSplits: Map<string, { processSteps: NodeStep[]; finalText: string }>;
  expertName: (id: string) => string;
  onOpenChanges: () => void;
  onOpenVisual: (nodeId?: string) => void;
}) {
  switch (item.kind) {
    case "plan":
      // 多步骤计划由顶部计划清单承载；单步骤计划只留一行说明
      if (multiStep || !item.plan.goalSummary.trim()) return null;
      return (
        <div className="flex min-w-0 items-center gap-2 py-[3px] text-[12.5px] text-fg-muted">
          <ListChecks size={13} className="shrink-0 text-fg-faint" />
          <span className="shrink-0">已制定计划</span>
          <span className="min-w-0 truncate text-fg-faint" title={item.plan.goalSummary}>{item.plan.goalSummary}</span>
        </div>
      );
    case "node": {
      const node = detail.nodes[item.nodeId];
      if (!node) return null;
      if (isSystemNodeId(node.nodeId)) {
        // 规划 / 汇总节点只展示其思考，不展示内部 JSON 等中间产物
        const thinking = (node.steps ?? []).filter((s) => s.kind === "thinking");
        return thinking.length > 0 ? <ActivityLog steps={thinking} live={node.status === "running"} keyPrefix={node.nodeId} /> : null;
      }
      return (
        <NodeActivity
          node={node}
          split={nodeSplits.get(node.nodeId)}
          multiStep={multiStep}
          turnFinished={turnFinished}
          expertName={expertName}
          onOpenVisual={onOpenVisual}
        />
      );
    }
    case "terminal":
      return <TerminalBlock text={item.text} defaultOpen={!turnFinished} />;
    case "approval":
      return (
        <div className="flex min-w-0 items-center gap-2 py-[3px] text-[12.5px] text-fg-muted" title={item.approval.summary}>
          {item.approved ? <ShieldCheck size={13} className="shrink-0 text-green" /> : <ShieldAlert size={13} className="shrink-0 text-red" />}
          <span className="shrink-0">{item.resolved ? (item.approved ? "已允许" : "已拒绝") : "审批已失效"}</span>
          <span className="min-w-0 truncate text-fg-faint">{item.approval.summary}</span>
          {item.feedback && <span className="min-w-0 truncate text-fg-faint">· {item.feedback}</span>}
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
      return (
        <div className="flex min-w-0 items-start gap-2 py-[3px] text-[12.5px] text-fg-muted">
          <ImageIcon size={13} className="mt-[3px] shrink-0 text-fg-faint" />
          <span className="min-w-0">
            已分析 {item.attachmentIds.length} 张图片
            {item.summary && <span className="text-fg-faint"> · {item.summary}</span>}
          </span>
        </div>
      );
    case "worktree":
      return <WorktreeRow item={item} onOpenChanges={onOpenChanges} />;
    default:
      return null;
  }
}

/** 业务节点的过程：单步骤任务直接平铺；多步骤任务每个节点一个可折叠分组 */
function NodeActivity({
  node,
  split,
  multiStep,
  turnFinished,
  expertName,
  onOpenVisual
}: {
  node: NodeState;
  split?: { processSteps: NodeStep[]; finalText: string };
  multiStep: boolean;
  turnFinished: boolean;
  expertName: (id: string) => string;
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
      textVariant={!turnFinished && !multiStep ? "answer" : "narration"}
      keyPrefix={node.nodeId}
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
      {open && hasBody && <div className="mt-0.5 ml-[6px] border-l border-line pl-3.5">{body}</div>}
    </div>
  );
}

function WorktreeRow({
  item,
  onOpenChanges
}: {
  item: Extract<TimelineItem, { kind: "worktree" }>;
  onOpenChanges: () => void;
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
          onClick={onOpenChanges}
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

function TerminalBlock({ text, defaultOpen = true }: { text: string; defaultOpen?: boolean }) {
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
  const [rejectingPlan, setRejectingPlan] = React.useState(false);
  const [planFeedback, setPlanFeedback] = React.useState("");
  const isResolved = resolved || !pending;
  const actionLabel =
    approval.actionType === "fs.writeFile"
      ? "写入文件"
      : approval.actionType.startsWith("computer.")
        ? "手机远程电脑操控"
        : approval.actionType === "plan.review"
          ? "执行前计划审查"
          : "执行命令";

  return (
    <div className={`rounded-xl p-3.5 ${isResolved ? "bg-subtle" : "bg-amber-bg"}`}>
      <div className={`mb-1.5 flex items-center gap-2 text-[13px] font-semibold ${isResolved ? "text-fg-muted" : "text-amber"}`}>
        {isResolved ? <ShieldCheck size={15} /> : <ShieldAlert size={15} />}
        <span>
          {isResolved ? `${actionLabel} · 已处理` : `${actionLabel} · 等待人工审批`}
        </span>
        {isResolved && (
          <span className={approved ? CHIP_GREEN : CHIP_RED}>{approved ? "已允许" : "已拒绝"}</span>
        )}
      </div>
      <div className="mb-2 text-[12.5px] leading-[1.6] break-words text-fg-muted">{approval.summary}</div>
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
      {approval.actionType.startsWith("computer.") && (
        <div className="mb-2 rounded-lg bg-surface/80 px-2.5 py-2 text-[11.5px] leading-[1.6] text-fg-muted">
          <div>目标应用：{approval.payload.frontApp ?? "未知"}</div>
          {approval.payload.x !== undefined && <div>坐标：({approval.payload.x}, {approval.payload.y})</div>}
          {approval.payload.text && <div className="break-all">文本：{approval.payload.text}</div>}
          {approval.payload.keys && <div>按键：{approval.payload.keys}</div>}
          {approval.payload.direction && <div>滚动：{approval.payload.direction} × {approval.payload.amount ?? 5}</div>}
          <div className="text-amber">此请求来自手机远程操控；允许后只执行这一次动作。</div>
        </div>
      )}
      {approval.payload.command && (
        <pre className="m-0 rounded-lg bg-surface/80 px-2.5 py-2 font-code text-[11.5px] break-all whitespace-pre-wrap text-fg">
          $ {approval.payload.command}
        </pre>
      )}
      {approval.payload.unifiedDiff && (
        <DiffView diffText={approval.payload.unifiedDiff} filePath={approval.payload.filePath} />
      )}
      {!isResolved && (
        <div className="mt-2.5 flex gap-2">
          <button
            type="button"
            className="flex items-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
            disabled={Boolean(busy)}
            onClick={() => onResolve(approval.approvalId, true)}
          >
            {busy === "approve" ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
            允许执行
          </button>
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
            拒绝
          </button>
        </div>
      )}
      {!isResolved && rejectingPlan ? (
        <div className="mt-2 flex flex-col gap-2">
          <textarea
            className="min-h-[64px] w-full resize-y rounded-lg border border-line-strong bg-surface px-2.5 py-2 text-[12px] text-fg outline-none focus:border-accent"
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

/** Codex 风格右上角浮动上下文卡片：展示当前分支「更改」与「来源」文件摘要 */
function CodexContextCard({
  task,
  detail,
  onOpenChanges,
  onOpenVisual
}: {
  task: TaskSummary;
  detail: TaskDetail | undefined;
  onOpenChanges: () => void;
  onOpenVisual: () => void;
}) {
  const { editedFiles, touchedFiles } = useMemo(() => {
    const edited = new Set<string>();
    const touched = new Set<string>();
    for (const node of Object.values(detail?.nodes ?? {})) {
      if (isSystemNodeId(node.nodeId)) continue;
      for (const step of node.steps ?? []) {
        if (step.kind !== "tool") continue;
        const info = classifyToolLabel(step.label);
        if (!info.target) continue;
        if (info.category === "edit") {
          edited.add(info.target);
          touched.add(info.target);
        } else if (info.category === "read") {
          touched.add(info.target);
        }
      }
    }
    return { editedFiles: [...edited], touchedFiles: [...touched] };
  }, [detail?.nodes]);

  const changedCount = detail?.worktree?.changedFiles ?? editedFiles.length;
  const branchLabel = detail?.worktree?.branch ?? task.branchName ?? "main";
  const repoName = baseName(task.workspacePath);
  const sources = (editedFiles.length > 0 ? editedFiles : touchedFiles).slice(0, 3);

  if (!repoName && sources.length === 0 && changedCount === 0) return null;

  return (
    <aside className="pointer-events-none absolute top-4 right-5 z-10 hidden w-[236px] min-[1220px]:block">
      <div className="pointer-events-auto rounded-2xl border border-line bg-surface/95 p-3.5 shadow-[0_6px_24px_rgba(0,0,0,0.06)] backdrop-blur-xs">
        {/* 更改 */}
        <div className="text-[11px] font-medium text-fg-faint">更改</div>
        <button
          type="button"
          onClick={onOpenChanges}
          className="mt-1.5 flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1 -mx-1.5 text-left text-[12px] text-fg transition-colors hover:bg-hover"
        >
          <GitBranch size={12.5} className="shrink-0 text-fg-muted" />
          <span className="min-w-0 flex-1 truncate font-medium">
            {repoName}
            {branchLabel ? <span className="font-normal text-fg-muted"> · {branchLabel}</span> : null}
          </span>
          {changedCount > 0 && (
            <span className="shrink-0 text-[11px] font-medium tabular-nums text-green">
              +{changedCount}
            </span>
          )}
        </button>

        {/* 来源 */}
        {sources.length > 0 && (
          <div className="mt-3 border-t border-line pt-2.5">
            <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-fg-faint">
              <span>来源</span>
              <span className="tabular-nums">{touchedFiles.length}</span>
            </div>
            <div className="space-y-1">
              {sources.map((filePath) => (
                <div
                  key={filePath}
                  title={filePath}
                  className="flex items-center gap-1.5 truncate text-[11.5px] text-fg-muted"
                >
                  <FileText size={11.5} className="shrink-0 text-fg-faint" />
                  <span className="truncate font-code text-[11px]">{shortenTarget(filePath, 26)}</span>
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={changedCount > 0 ? onOpenChanges : onOpenVisual}
              className="mt-2 inline-flex items-center gap-1.5 text-[11.5px] text-fg-faint transition-colors hover:text-fg"
            >
              <Link2 size={11.5} />
              <span>查看全部</span>
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
