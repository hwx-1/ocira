import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleSlash,
  CircleX,
  ExternalLink,
  GitBranch,
  GitMerge,
  Loader2,
  MessageSquare,
  Network,
  PanelRight,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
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
  type TaskDetail,
  type TaskSummary,
  type TimelineItem
} from "../lib/workspace-types";
import { DiffView } from "./DiffView";
import { AgentVisualBoard } from "./visual/AgentVisualBoard";
import { EphemeralSwarmCard } from "./EphemeralSwarmCard";
import { AgentCollabStrip } from "./visual/AgentCollabStrip";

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

/** 提取本轮最终交付结果文本（过滤系统调度横幅，保留业务专家干净产出） */
function extractTurnResult(workNodes: NodeState[]): { sections: Array<{ title: string; content: string }>; plain: string } {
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

/** Codex 式任务线程：顶部标题栏 + 思考过程/最终结果分层对话流 + 底部输入框 */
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
    const running = workNodes.filter((n) => n.status === "running" || n.status === "waiting_approval").length;
    return { nodeCount: workNodes.length, agentCount: agents.size, running };
  }, [detail?.nodes]);

  const openVisualForNode = (nodeId?: string) => {
    setThreadMode("visual");
    if (nodeId) {
      setFocusNodeRequest({ nodeId, nonce: Date.now() });
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
      <header className="flex h-[46px] shrink-0 items-center gap-2 border-b border-line px-3.5">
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
        <div className="flex-1" />
        {/* 对话流 / 编程视图 切换 */}
        <div className="inline-flex shrink-0 items-center rounded-lg border border-line bg-subtle p-0.5 text-[11.5px]">
          <button
            type="button"
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
              threadMode === "chat" ? "bg-surface font-medium text-fg shadow-xs" : "text-fg-muted hover:text-fg"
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
              threadMode === "visual" ? "bg-surface font-medium text-fg shadow-xs" : "text-fg-muted hover:text-fg"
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
        <div className="min-h-0 flex-1 overflow-y-auto" ref={scrollRef} onScroll={handleScroll}>
          <div className="mx-auto flex w-full max-w-[760px] flex-col gap-5 px-6 pt-6 pb-4 max-[980px]:px-3.5">
            {turns.map((turn, idx) => (
              <TurnSection
                key={`${task.id}_${turn.key}`}
                turn={turn}
                isLastTurn={idx === turns.length - 1}
                task={task}
                detail={detail}
                experts={experts}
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
      )}

      <div className="shrink-0 px-6 pt-1.5 pb-4 max-[980px]:px-3.5">{composer}</div>
    </div>
  );
}

/**
 * 单轮对话视图（对齐 Codex 桌面端体验）：
 * - 未出最终结果前：实时展开思考过程与阶段性汇报（规划、工具调用、思考流、执行步骤）；
 * - 产生最终结果后：过程自动折叠为一行可点击的摘要条，由最终结果直接覆盖主展示区；
 * - 任何待人工审批卡片始终置顶可见，不被折叠隐藏。
 */
function TurnSection({
  turn,
  isLastTurn,
  task,
  detail,
  experts,
  expertName,
  pendingIds,
  approvalBusy,
  onResolve,
  onOpenChanges,
  onOpenVisual
}: {
  turn: TurnGroup;
  isLastTurn: boolean;
  task: TaskSummary;
  detail: TaskDetail | undefined;
  experts: ExpertConfig[];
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
  const { plain: finalResult } = useMemo(() => extractTurnResult(workNodes), [workNodes]);
  const errorSummary = useMemo(() => (turnStatus === "failed" ? extractTurnError(allNodes) : ""), [turnStatus, allNodes]);

  // 收集正在运行中的阶段性进展与思考文本
  const runningNode = useMemo(
    () => workNodes.find((n) => n.status === "running") ?? allNodes.find((n) => n.status === "running"),
    [workNodes, allNodes]
  );
  const allPhases = useMemo(() => {
    const list: Array<{ nodeTitle: string; phase: string; active: boolean }> = [];
    for (const node of workNodes) {
      node.phases.forEach((phase, idx) => {
        list.push({
          nodeTitle: node.title,
          phase,
          active: node.status === "running" && idx === node.phases.length - 1
        });
      });
    }
    return list;
  }, [workNodes]);

  const activeThinking = runningNode?.thinking.trim() ?? "";
  const latestPhase = allPhases[allPhases.length - 1]?.phase ?? "";
  const completedWorkCount = workNodes.filter((n) => n.status === "completed").length;

  // 待审批项（始终显示，不折叠）与提交后的工作树卡片（结果下方展示）
  const pendingApprovalItems = turn.items.filter(
    (it): it is Extract<TimelineItem, { kind: "approval" }> =>
      it.kind === "approval" && !it.resolved && pendingIds.has(it.approval.approvalId)
  );
  const committedWorktreeItem = [...turn.items]
    .reverse()
    .find((it): it is Extract<TimelineItem, { kind: "worktree" }> => it.kind === "worktree" && it.action === "committed");

  const processItems = turn.items.filter((it) => {
    if (it.kind === "finished") return false;
    if (it.kind === "approval" && !it.resolved && pendingIds.has(it.approval.approvalId)) return false;
    return true;
  });

  // 默认行为：未出结果（运行中）自动展开过程；出结果后自动折叠，由最终结果覆盖展示，点击可随时展开过程
  const autoOpenProcess = !isFinished;
  const processOpen = manualProcessOpen ?? autoOpenProcess;

  // 运行中顶部实时状态文案
  const liveStatusLabel = useMemo(() => {
    if (!detail?.loaded && isLastTurn) return "正在同步任务进展…";
    if (turnStatus === "queued") return "任务排队中，等待执行槽位…";
    if (latestPhase && runningNode) return `${runningNode.title} · ${latestPhase}`;
    if (activeThinking && runningNode) return `正在思考 · ${runningNode.title}`;
    if (runningNode) {
      if (isSystemNodeId(runningNode.nodeId)) return "正在思考并拆解执行计划…";
      return `正在执行 · ${runningNode.title}`;
    }
    return "正在思考并拆解任务…";
  }, [detail?.loaded, isLastTurn, turnStatus, latestPhase, activeThinking, runningNode]);

  // 完成后折叠条摘要文案
  const collapsedSummaryLabel = useMemo(() => {
    const parts: string[] = [];
    if (workNodes.length > 0) {
      parts.push(`已完成 ${completedWorkCount}/${workNodes.length} 个步骤`);
    } else if (allNodes.length > 0) {
      parts.push(`已执行 ${allNodes.length} 个阶段`);
    }
    if (allPhases.length > 0) {
      parts.push(`${allPhases.length} 项过程操作`);
    }
    if (parts.length === 0) {
      return turnStatus === "completed" ? "思考与执行已完成" : turnStatus === "cancelled" ? "执行已取消" : "执行已中止";
    }
    return parts.join(" · ");
  }, [workNodes.length, completedWorkCount, allNodes.length, allPhases.length, turnStatus]);

  return (
    <div className="flex flex-col gap-3">
      {/* 用户消息气泡 */}
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-[18px] bg-bubble px-4 py-2.5 text-[13px] leading-[1.65] break-words whitespace-pre-wrap text-fg">
          {turn.prompt}
        </div>
      </div>

      {/* 多 Agent 认领与实时进度概览条（本轮出现业务节点时展示，点击可打开编程视图与任务详情） */}
      {workNodes.length > 0 && (
        <AgentCollabStrip workNodes={workNodes} experts={experts} onOpenVisual={onOpenVisual} />
      )}

      {/* 思考与执行过程区块：未出结果时展开展示思考与阶段汇报；出结果后自动折叠为一行可点击查看过程 */}
      {(isRunning || processItems.length > 0 || (!detail?.loaded && isLastTurn)) && (
        <div
          className={
            processOpen
              ? "overflow-hidden rounded-xl border border-line bg-subtle/50"
              : "flex flex-col"
          }
        >
          <button
            type="button"
            className={
              processOpen
                ? "flex w-full items-center gap-2 border-b border-line/70 px-3 py-2 text-left text-xs text-fg-muted hover:bg-hover/60"
                : "group inline-flex w-fit max-w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-xs text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            }
            onClick={() => setManualProcessOpen(!processOpen)}
            aria-expanded={processOpen}
          >
            {isRunning ? (
              <Loader2 size={13} className="shrink-0 animate-spin text-fg-muted" />
            ) : (
              <Brain size={13} className="shrink-0 text-fg-faint group-hover:text-fg-muted" />
            )}
            <span className="min-w-0 truncate font-medium text-fg/85">
              {isRunning ? liveStatusLabel : collapsedSummaryLabel}
            </span>
            {workNodes.length > 0 && isRunning && (
              <span className="shrink-0 rounded-full bg-active px-1.5 py-0.5 text-[10px] tabular-nums text-fg-muted">
                {completedWorkCount}/{workNodes.length}
              </span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-1 text-[11px] text-fg-faint">
              <span>{processOpen ? "收起过程" : "查看过程"}</span>
              {processOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </span>
          </button>

          {processOpen && (
            <div className="flex flex-col gap-2.5 p-3">
              {/* 实时思考流预览（模型输出 reasoning 时展示） */}
              {isRunning && activeThinking && (
                <div className="rounded-lg border border-line/70 bg-surface/80 px-3 py-2">
                  <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-fg-faint">
                    <Sparkles size={11} />
                    <span>思考过程</span>
                  </div>
                  <div className="max-h-[140px] overflow-y-auto text-[12px] leading-[1.6] break-words whitespace-pre-wrap text-fg-muted">
                    {activeThinking}
                  </div>
                </div>
              )}

              {/* 实时阶段性回报（工具调用链） */}
              {isRunning && allPhases.length > 0 && (
                <div className="flex flex-col gap-1 rounded-lg border border-line/70 bg-surface/80 px-3 py-2">
                  <div className="mb-0.5 text-[11px] font-medium text-fg-faint">阶段进展</div>
                  {allPhases.slice(-6).map((entry, idx) => (
                    <div key={`${entry.phase}_${idx}`} className="flex items-center gap-1.5 text-[12px] text-fg-muted">
                      {entry.active ? (
                        <Loader2 size={11} className="shrink-0 animate-spin text-fg-muted" />
                      ) : (
                        <Check size={11} className="shrink-0 text-green" />
                      )}
                      <span className="min-w-0 truncate">{entry.phase}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* 还没有任何事件时的明确等待提示 */}
              {processItems.length === 0 && (
                <div className={META_ROW}>
                  <Loader2 size={12} className="animate-spin" />
                  <span>{turnStatus === "queued" ? "排队等待执行槽位…" : "主控专家正在理解需求并规划执行步骤…"}</span>
                </div>
              )}

              {/* 完整过程时间线项 */}
              {detail &&
                processItems.map((item, i) => (
                  <TimelineRow
                    key={i}
                    item={item}
                    detail={detail}
                    expertName={expertName}
                    pendingIds={pendingIds}
                    approvalBusy={approvalBusy}
                    onResolve={onResolve}
                    onOpenChanges={onOpenChanges}
                  />
                ))}
            </div>
          )}
        </div>
      )}

      {/* 待人工审批卡片：始终暴露在主对话流中，不受过程折叠影响 */}
      {pendingApprovalItems.map((item) => (
        <ApprovalCard
          key={item.approval.approvalId}
          item={item}
          pending
          busy={approvalBusy[item.approval.approvalId]}
          onResolve={onResolve}
        />
      ))}

      {/* 最终结果覆盖区：任务完成后直接呈现干净结果，无需点开折叠节点 */}
      {isFinished && finalResult && (
        <div className="text-[13.5px] leading-[1.7] text-fg">
          <FormattedResult text={finalResult} />
        </div>
      )}

      {/* 已完成但未输出正文（例如纯工具/工作树变更任务） */}
      {turnStatus === "completed" && !finalResult && (
        <div className={META_ROW}>
          <CircleCheck size={14} className="text-green" />
          <span>任务已完成，可点击上方「查看过程」浏览执行详情</span>
        </div>
      )}

      {/* 工作树变更快捷入口：放在最终结果下方，便于直接审阅代码变更 */}
      {isFinished && committedWorktreeItem?.hasChanges && (
        <WorktreeRow item={committedWorktreeItem} onOpenChanges={onOpenChanges} />
      )}

      {/* 失败或取消状态反馈 */}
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

/** 轻量级结果排版：支持围栏代码块、标题、列表与行内代码，零额外依赖 */
function FormattedResult({ text }: { text: string }) {
  const blocks = useMemo(() => {
    const result: Array<{ kind: "code"; lang: string; content: string } | { kind: "text"; content: string }> = [];
    const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
    let lastIdx = 0;
    let match: RegExpExecArray | null;
    while ((match = fenceRe.exec(text)) !== null) {
      if (match.index > lastIdx) {
        result.push({ kind: "text", content: text.slice(lastIdx, match.index) });
      }
      result.push({ kind: "code", lang: match[1] || "", content: match[2].replace(/\n$/, "") });
      lastIdx = fenceRe.lastIndex;
    }
    if (lastIdx < text.length) {
      result.push({ kind: "text", content: text.slice(lastIdx) });
    }
    return result;
  }, [text]);

  return (
    <div className="flex flex-col gap-2.5 break-words">
      {blocks.map((block, idx) =>
        block.kind === "code" ? (
          <div key={idx} className="overflow-hidden rounded-xl border border-line bg-subtle">
            {block.lang && (
              <div className="border-b border-line px-3 py-1 font-code text-[11px] text-fg-faint">{block.lang}</div>
            )}
            <pre className="m-0 overflow-x-auto p-3 font-code text-[12px] leading-[1.6] text-fg">
              <code>{block.content}</code>
            </pre>
          </div>
        ) : (
          <TextBlock key={idx} content={block.content} />
        )
      )}
    </div>
  );
}

function renderInline(line: string): React.ReactNode {
  const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      return (
        <code key={idx} className="rounded bg-active px-1 py-0.5 font-code text-[12px] text-fg">
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length >= 4) {
      return (
        <strong key={idx} className="font-semibold text-fg">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

function TextBlock({ content }: { content: string }) {
  const lines = content.split("\n");
  const elements: React.ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const cls =
        level === 1
          ? "mt-1 text-[16px] font-semibold text-fg"
          : level === 2
            ? "mt-1 text-[14.5px] font-semibold text-fg"
            : "mt-0.5 text-[13.5px] font-semibold text-fg";
      elements.push(
        <div key={i} className={cls}>
          {renderInline(headingMatch[2])}
        </div>
      );
      i++;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      const start = i;
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ""));
        i++;
      }
      elements.push(
        <ul key={start} className="my-0.5 flex list-disc flex-col gap-1 pl-5">
          {items.map((item, j) => (
            <li key={j}>{renderInline(item)}</li>
          ))}
        </ul>
      );
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      const start = i;
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      elements.push(
        <ol key={start} className="my-0.5 flex list-decimal flex-col gap-1 pl-5">
          {items.map((item, j) => (
            <li key={j}>{renderInline(item)}</li>
          ))}
        </ol>
      );
      continue;
    }
    const paraLines: string[] = [];
    const start = i;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,3})\s+/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    elements.push(
      <p key={start} className="m-0 whitespace-pre-wrap">
        {paraLines.map((pl, j) => (
          <React.Fragment key={j}>
            {j > 0 && "\n"}
            {renderInline(pl)}
          </React.Fragment>
        ))}
      </p>
    );
  }
  return <>{elements}</>;
}

function TimelineRow({
  item,
  detail,
  expertName,
  pendingIds,
  approvalBusy,
  onResolve,
  onOpenChanges
}: {
  item: TimelineItem;
  detail: TaskDetail;
  expertName: (id: string) => string;
  pendingIds: Set<string>;
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean, feedback?: string) => void;
  onOpenChanges: () => void;
}) {
  switch (item.kind) {
    case "follow_up":
      return null;
    case "worktree":
      return <WorktreeRow item={item} onOpenChanges={onOpenChanges} />;
    case "vision":
      return (
        <div>
          <p className="m-0 mb-1 text-[12.5px] leading-[1.65] whitespace-pre-wrap text-fg-muted">
            🖼 已分析 {item.attachmentIds.length} 张图片附件：{item.summary}
          </p>
          <span className="text-xs text-fg-faint">视觉模型产出已并入任务上下文</span>
        </div>
      );
    case "plan":
      return (
        <div className="rounded-lg border border-line/70 bg-surface px-3 py-2">
          <p className="m-0 mb-0.5 text-[12.5px] leading-[1.6] whitespace-pre-wrap text-fg">{item.plan.goalSummary}</p>
          <span className="text-[11px] text-fg-faint">已拆解 {item.plan.nodes.length} 个执行步骤</span>
        </div>
      );
    case "node": {
      const node = detail.nodes[item.nodeId];
      if (!node) return null;
      return <NodeCard node={node} expertName={expertName} />;
    }
    case "terminal":
      return <TerminalBlock text={item.text} />;
    case "approval":
      return (
        <ApprovalCard
          item={item}
          pending={pendingIds.has(item.approval.approvalId)}
          busy={approvalBusy[item.approval.approvalId]}
          onResolve={onResolve}
        />
      );
    case "job":
      return (
        <div className="flex items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2 text-[12.5px] text-fg-muted">
          <Terminal size={13} className="shrink-0 text-fg-faint" />
          <span className="min-w-0 flex-1 truncate font-code text-[11.5px]" title={item.command}>
            {item.command}
          </span>
          {item.status === "running" ? (
            <span className={CHIP_GRAY}>
              <Loader2 size={10} className="animate-spin" />
              后台运行
            </span>
          ) : item.status === "completed" ? (
            <span className={CHIP_GREEN}>已完成</span>
          ) : (
            <span className={CHIP_RED}>{item.status}</span>
          )}
        </div>
      );
    case "finished":
      return null;
  }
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
          <GitBranch size={14} className="shrink-0 text-fg-muted" />
          <span>
            已创建隔离工作树 <code className="font-code text-[11.5px]">{item.branch}</code>
            ，变更不会影响主工作区
          </span>
        </div>
      );
    case "committed":
      return item.hasChanges ? (
        <button
          type="button"
          className="flex w-full items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2 text-left text-[12.5px] text-fg hover:bg-subtle"
          onClick={onOpenChanges}
        >
          <GitBranch size={14} className="shrink-0 text-fg-muted" />
          <span className="flex-1">
            变更了 {item.changedFiles} 个文件（已提交到 {item.branch}）
          </span>
          <ChevronRight size={13} className="shrink-0 text-fg-faint" />
        </button>
      ) : (
        <div className={META_ROW}>
          <GitBranch size={14} className="shrink-0 text-fg-faint" />
          <span>本轮未产生代码变更</span>
        </div>
      );
    case "applied":
      return (
        <div className={META_ROW}>
          <GitMerge size={14} className="shrink-0 text-green" />
          <span>已把 {item.changedFiles} 个文件的变更应用到主工作区（暂存未提交）</span>
        </div>
      );
    case "discarded":
      return (
        <div className={META_ROW}>
          <Trash2 size={14} className="shrink-0 text-fg-faint" />
          <span>已丢弃隔离工作树与分支 {item.branch}</span>
        </div>
      );
  }
}

function NodeStatusIcon({ status }: { status: NodeState["status"] }) {
  switch (status) {
    case "running":
      return <Loader2 size={14} className="animate-spin text-fg-muted" />;
    case "waiting_approval":
      return <ShieldAlert size={14} className="text-amber" />;
    case "completed":
      return <CircleCheck size={14} className="text-green" />;
    case "failed":
      return <CircleX size={14} className="text-red" />;
    default:
      return <Circle size={14} className="text-fg-faint" />;
  }
}

function NodeCard({ node, expertName }: { node: NodeState; expertName: (id: string) => string }) {
  const [manual, setManual] = useState<boolean | null>(null);
  const autoOpen = node.status === "running" || node.status === "waiting_approval" || node.status === "failed";
  const open = manual ?? autoOpen;

  const outRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = outRef.current;
    if (el && open) el.scrollTop = el.scrollHeight;
  }, [node.output, open]);

  const hasDetail = Boolean(node.output || node.thinking || node.phases.length > 0);

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      <button
        type="button"
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12.5px] text-fg hover:bg-subtle"
        onClick={() => setManual(!open)}
      >
        {open ? <ChevronDown size={13} className="shrink-0 text-fg-faint" /> : <ChevronRight size={13} className="shrink-0 text-fg-faint" />}
        <NodeStatusIcon status={node.status} />
        <span className="min-w-0 flex-1 truncate font-medium">{node.title}</span>
        {node.phases.length > 0 && (
          <span className="shrink-0 rounded-full bg-active px-1.5 py-0.5 text-[10px] text-fg-faint">
            {node.phases.length} 步操作
          </span>
        )}
        <span className="shrink-0 text-[11px] text-fg-faint">{expertName(node.expertId)}</span>
      </button>
      {open && hasDetail && (
        <div className="border-t border-line bg-subtle/60">
          {node.phases.length > 0 && (
            <div className="flex flex-col gap-1 border-b border-line/70 px-3 py-2">
              {node.phases.map((phase, idx) => (
                <div key={`${phase}_${idx}`} className="flex items-center gap-1.5 text-[11.5px] text-fg-muted">
                  <Check size={11} className="shrink-0 text-fg-faint" />
                  <span className="min-w-0 truncate">{phase}</span>
                </div>
              ))}
            </div>
          )}
          {node.thinking && (
            <div className="border-b border-line/70 px-3 py-2">
              <div className="mb-1 text-[10.5px] font-medium text-fg-faint">思考记录</div>
              <pre className="m-0 max-h-[140px] overflow-y-auto font-sans text-[11.5px] leading-[1.55] break-words whitespace-pre-wrap text-fg-muted">
                {node.thinking}
              </pre>
            </div>
          )}
          {node.output && (
            <pre
              className="m-0 max-h-[260px] overflow-y-auto p-3 font-code text-[11.5px] leading-[1.6] break-words whitespace-pre-wrap text-fg-muted"
              ref={outRef}
            >
              {node.output}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

function TerminalBlock({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const pinnedRef = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [text]);
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      <div className="flex items-center gap-1.5 border-b border-line bg-subtle px-3 py-1.5 text-xs text-fg-muted">
        <Terminal size={12} />
        <span>终端输出</span>
      </div>
      <pre
        className="m-0 max-h-[240px] overflow-y-auto bg-subtle p-3 font-code text-[11.5px] leading-[1.6] break-words whitespace-pre-wrap text-fg-muted"
        ref={ref}
        onScroll={() => {
          const el = ref.current;
          if (el) pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {text}
      </pre>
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
    <div className={`rounded-xl border p-3 ${isResolved ? "border-line bg-subtle" : "border-amber-border bg-amber-bg"}`}>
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
        <div className="mb-2 rounded-lg border border-line bg-surface p-2.5">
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
        <div className="mb-2 rounded-lg border border-line bg-surface px-2.5 py-2 text-[11.5px] leading-[1.6] text-fg-muted">
          <div>目标应用：{approval.payload.frontApp ?? "未知"}</div>
          {approval.payload.x !== undefined && <div>坐标：({approval.payload.x}, {approval.payload.y})</div>}
          {approval.payload.text && <div className="break-all">文本：{approval.payload.text}</div>}
          {approval.payload.keys && <div>按键：{approval.payload.keys}</div>}
          {approval.payload.direction && <div>滚动：{approval.payload.direction} × {approval.payload.amount ?? 5}</div>}
          <div className="text-amber">此请求来自手机远程操控；允许后只执行这一次动作。</div>
        </div>
      )}
      {approval.payload.command && (
        <pre className="m-0 rounded-lg border border-line bg-surface px-2.5 py-2 font-code text-[11.5px] break-all whitespace-pre-wrap text-fg">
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
            className="flex items-center gap-1.5 rounded-full border border-line-strong bg-surface px-3.5 py-1.5 text-[12.5px] font-medium text-red hover:bg-red-bg disabled:opacity-50"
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
