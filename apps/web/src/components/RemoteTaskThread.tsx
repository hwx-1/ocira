"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  CircleSlash,
  Compass,
  FileImage,
  GitBranch,
  Lightbulb,
  Loader2,
  ListChecks,
  PauseCircle,
  PencilLine,
  RotateCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal
} from "lucide-react";
import type { TaskInputReply } from "@myagent/protocol-sdk";
import { MarkdownMessage } from "@/components/MarkdownMessage";
import { Button } from "@/components/ui/button";
import type { PendingApproval, RemoteTask } from "@/lib/remote-client";
import {
  extractTurnError,
  extractTurnResult,
  getFinalAnswer,
  getNodeResultText,
  getTurnFollowUp,
  groupTimelineTurns,
  isSystemNodeId,
  isTurnFinished,
  normalizeTurnStatus,
  type TaskTimelineState,
  type TimelineItem,
  type TimelineNextStep,
  type TimelineNode,
  type TimelineTaskInput,
  type TimelineTurnFollowUp,
  type TimelineTurnGroup
} from "@/lib/remote-task-timeline";

interface RemoteTaskThreadProps {
  task: RemoteTask;
  timeline: TaskTimelineState;
  approvals: PendingApproval[];
  peerOnline: boolean;
  loadingHistory: boolean;
  loadingOlder: boolean;
  hasMore: boolean;
  busy: boolean;
  onBack: () => void;
  onRefresh: () => void;
  onLoadOlder: () => void;
  onFollowUp: (prompt: string) => Promise<void>;
  onReplyInput?: (inputReply: TaskInputReply) => Promise<void>;
  onCancel: () => Promise<void>;
  onResolveApproval: (approvalId: string, approved: boolean, feedback?: string) => Promise<void>;
}

function baseName(filePath: string): string {
  const parts = filePath.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || filePath;
}

function statusLabel(status: string): string {
  switch (status) {
    case "running":
      return "执行中";
    case "queued":
      return "排队中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
    case "waiting_input":
      return "等待回答";
    case "interrupted":
      return "已中断";
    default:
      return status;
  }
}

function resolveNode(timeline: TaskTimelineState, round: number, nodeId: string): TimelineNode | undefined {
  return (
    timeline.nodes[`${round}:${nodeId}`] ??
    Object.values(timeline.nodes).find((entry) => entry.id === nodeId && entry.round === round)
  );
}

/**
 * Qoder / Codex 风格远程任务对话视图（适配手机浏览器与桌面浏览器）：
 * - 完整展示多轮对话、可折叠思考与执行过程（实时思考流、阶段进展、节点输出）、待审批卡片与 Markdown 最终回答；
 * - 底部支持随时追问续聊（task.followUp）。
 */
export function RemoteTaskThread({
  task,
  timeline,
  approvals,
  peerOnline,
  loadingHistory,
  loadingOlder,
  hasMore,
  busy,
  onBack,
  onRefresh,
  onLoadOlder,
  onFollowUp,
  onReplyInput,
  onCancel,
  onResolveApproval
}: RemoteTaskThreadProps) {
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const [jumpVisible, setJumpVisible] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const isActive = task.status === "running" || task.status === "queued";
  const taskApprovals = useMemo(
    () => approvals.filter((a) => a.taskId === task.id),
    [approvals, task.id]
  );
  const pendingById = useMemo(
    () => new Map(taskApprovals.map((a) => [a.approvalId, a])),
    [taskApprovals]
  );
  const turns = useMemo(
    () => groupTimelineTurns(task.prompt, timeline.items),
    [task.prompt, timeline.items]
  );
  const latestTurn = turns[turns.length - 1];
  const latestFollowUp = latestTurn ? getTurnFollowUp(timeline, latestTurn.round) : undefined;
  const composerPlaceholder = isActive
    ? "执行中追加：本轮结束后排队续跑…"
    : latestFollowUp?.nextSteps[0]?.prompt
      ? `建议下一步：${latestFollowUp.nextSteps[0].label}`
      : "继续对话或给电脑下发新指令…";

  const handleQuickFollowUp = async (nextPrompt: string) => {
    const text = nextPrompt.trim();
    if (!text || sending || !peerOnline) return;
    setSending(true);
    try {
      await onFollowUp(text);
      pinnedRef.current = true;
    } finally {
      setSending(false);
    }
  };

  const handleFillFollowUp = (nextPrompt: string) => {
    setPrompt(nextPrompt);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      el?.focus();
      if (el) el.setSelectionRange(el.value.length, el.value.length);
    });
  };

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
    pinnedRef.current = pinned;
    setJumpVisible(!pinned);
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [timeline]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    pinnedRef.current = true;
    setJumpVisible(false);
  }, [task.id]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [prompt]);

  const jumpToBottom = () => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    pinnedRef.current = true;
    setJumpVisible(false);
  };

  const handleSubmit = async () => {
    const text = prompt.trim();
    if (!text || sending || !peerOnline) return;
    setSending(true);
    try {
      await onFollowUp(text);
      setPrompt("");
      pinnedRef.current = true;
    } finally {
      setSending(false);
    }
  };

  const displayedTitle = task.title?.trim() || task.prompt;

  return (
    <div className="flex h-dvh flex-col bg-background text-foreground">
      {/* 顶部栏 */}
      <header className="flex shrink-0 items-center gap-2 border-b border-border bg-background/95 px-3 py-2.5 backdrop-blur">
        <Button size="sm" variant="ghost" onClick={onBack} aria-label="返回任务列表" className="h-8 w-8 shrink-0 p-0">
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold">{displayedTitle}</div>
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span
              className={`inline-block h-1.5 w-1.5 rounded-full ${
                isActive ? "animate-pulse bg-emerald-500" : task.status === "failed" ? "bg-destructive" : "bg-muted-foreground/60"
              }`}
            />
            <span>{statusLabel(task.status)}</span>
            {task.workspacePath && (
              <>
                <span>·</span>
                <span className="truncate">{baseName(task.workspacePath)}</span>
              </>
            )}
            {task.branchName && (
              <>
                <span>·</span>
                <span className="truncate font-mono">{task.branchName}</span>
              </>
            )}
          </div>
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={onRefresh}
          disabled={!peerOnline || loadingHistory}
          aria-label="刷新任务事件"
          className="h-8 w-8 shrink-0 p-0"
        >
          <RotateCw className={`h-4 w-4 ${loadingHistory ? "animate-spin" : ""}`} />
        </Button>
        {isActive && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void onCancel()}
            disabled={!peerOnline || busy}
            aria-label="停止任务"
            className="h-8 shrink-0 gap-1 px-2 text-xs text-destructive hover:text-destructive"
          >
            <Square className="h-3.5 w-3.5" />
            停止
          </Button>
        )}
      </header>

      {/* 对话与思考过程主滚动区 */}
      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} onScroll={handleScroll} className="h-full overflow-y-auto">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-5 px-3.5 py-4 sm:px-5">
            {!peerOnline && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                桌面端当前离线，显示已同步内容；上线后会自动恢复实时同步。
              </div>
            )}

            {hasMore && (
              <div className="flex justify-center">
                <Button size="sm" variant="ghost" onClick={onLoadOlder} disabled={loadingOlder || !peerOnline}>
                  {loadingOlder ? "正在加载更早记录…" : "加载更早记录"}
                </Button>
              </div>
            )}

            {loadingHistory && timeline.items.length === 0 && (
              <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>正在同步完整对话与思考过程…</span>
              </div>
            )}

            {/* 孤立的待审计划卡片兜底 */}
            {taskApprovals
              .filter(
                (a) =>
                  a.actionType === "plan.review" &&
                  !timeline.items.some((it) => it.kind === "plan" && it.approvalId === a.approvalId)
              )
              .map((approval) => (
                <InlineApprovalCard
                  key={approval.approvalId}
                  approval={approval}
                  busy={busy}
                  onResolve={onResolveApproval}
                />
              ))}

            {turns.map((turn, idx) => (
              <TurnSection
                key={turn.key}
                turn={turn}
                isLastTurn={idx === turns.length - 1}
                taskStatus={task.status}
                timeline={timeline}
                pendingById={pendingById}
                peerOnline={peerOnline}
                busy={busy || sending}
                taskTerminal={!isActive}
                onResolveApproval={onResolveApproval}
                onSendFollowUp={handleQuickFollowUp}
                onFillFollowUp={handleFillFollowUp}
                onReplyInput={onReplyInput}
              />
            ))}
          </div>
        </div>

        {jumpVisible && (
          <button
            type="button"
            onClick={jumpToBottom}
            className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-background px-3 py-1.5 text-xs text-muted-foreground shadow-md hover:text-foreground"
          >
            <ArrowDown className="h-3 w-3" />
            回到底部
          </button>
        )}
      </div>

      {/* 底部追问输入框 */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSubmit();
        }}
        className="shrink-0 border-t border-border bg-background px-3 py-2.5 sm:px-4"
      >
        <div className="mx-auto flex w-full max-w-2xl items-end gap-2 rounded-2xl border border-input bg-surface px-3 py-2 focus-within:ring-2 focus-within:ring-ring">
          <textarea
            ref={textareaRef}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            rows={1}
            disabled={!peerOnline || sending}
            placeholder={composerPlaceholder}
            className="max-h-36 min-h-[24px] flex-1 resize-none bg-transparent text-sm leading-6 text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <Button
            type="submit"
            size="sm"
            disabled={!peerOnline || sending || !prompt.trim()}
            className="h-8 shrink-0 gap-1 rounded-xl px-3"
          >
            {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
            发送
          </Button>
        </div>
      </form>
    </div>
  );
}

function TurnSection({
  turn,
  isLastTurn,
  taskStatus,
  timeline,
  pendingById,
  peerOnline,
  busy,
  taskTerminal,
  onResolveApproval,
  onSendFollowUp,
  onFillFollowUp,
  onReplyInput
}: {
  turn: TimelineTurnGroup;
  isLastTurn: boolean;
  taskStatus: string;
  timeline: TaskTimelineState;
  pendingById: Map<string, PendingApproval>;
  peerOnline: boolean;
  busy: boolean;
  taskTerminal: boolean;
  onResolveApproval: (approvalId: string, approved: boolean, feedback?: string) => Promise<void>;
  onSendFollowUp: (prompt: string) => Promise<void>;
  onFillFollowUp: (prompt: string) => void;
  onReplyInput?: (inputReply: TaskInputReply) => Promise<void>;
}) {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);

  const finishItem = useMemo(
    () =>
      [...turn.items]
        .reverse()
        .find((it): it is Extract<TimelineItem, { kind: "finished" }> => it.kind === "finished"),
    [turn.items]
  );

  const isRunning =
    isLastTurn && !finishItem && !taskTerminal && (taskStatus === "running" || taskStatus === "queued");
  const rawStatus = finishItem ? finishItem.status : isLastTurn ? taskStatus ?? "completed" : "completed";
  // 远程查看可能遇到 interrupted 等非常规终态：除 running/queued 外一律按已结束处理（对齐桌面端），
  // 否则过程会一直展开、最终回答也不会以 Markdown 呈现。
  const turnStatus = normalizeTurnStatus(rawStatus);
  const isFinished = isTurnFinished(rawStatus);

  const allNodes = useMemo(() => {
    const seen = new Set<string>();
    const list: TimelineNode[] = [];
    for (const item of turn.items) {
      if (item.kind !== "node") continue;
      const key = `${item.round}:${item.nodeId}`;
      if (seen.has(key)) continue;
      const node = resolveNode(timeline, item.round, item.nodeId);
      if (node) {
        seen.add(key);
        list.push(node);
      }
    }
    return list;
  }, [timeline, turn.items]);

  const workNodes = useMemo(() => allNodes.filter((n) => !isSystemNodeId(n.id)), [allNodes]);
  const finalResult = useMemo(
    () => getFinalAnswer(timeline, turn.round) || extractTurnResult(workNodes).plain,
    [timeline, turn.round, workNodes]
  );
  const errorSummary = useMemo(
    () => (rawStatus === "failed" ? finishItem?.error || extractTurnError(allNodes) : ""),
    [allNodes, rawStatus, finishItem]
  );

  const runningNode = useMemo(
    () =>
      workNodes.find((n) => n.status === "running" || n.status === "waiting_approval") ??
      allNodes.find((n) => n.status === "running" || n.status === "waiting_approval"),
    [allNodes, workNodes]
  );

  const allPhases = useMemo(() => {
    const list: Array<{ phase: string; active: boolean }> = [];
    for (const node of workNodes) {
      node.phases.forEach((phase, idx) => {
        list.push({
          phase,
          active: node.status === "running" && idx === node.phases.length - 1
        });
      });
    }
    return list;
  }, [workNodes]);

  const activeThinking = useMemo(() => {
    if (runningNode?.thinking.trim()) return runningNode.thinking.trim();
    for (let i = allNodes.length - 1; i >= 0; i -= 1) {
      const text = allNodes[i].thinking.trim();
      if (text) return text;
    }
    return "";
  }, [allNodes, runningNode]);

  const latestPhase = allPhases[allPhases.length - 1]?.phase ?? "";
  const completedWorkCount = workNodes.filter((n) => n.status === "completed").length;

  const isPendingItem = (item: TimelineItem): boolean => {
    if (taskTerminal || timeline.finished !== undefined) return false;
    if (item.kind === "approval" && item.actionType !== "plan.review") {
      return item.status === "pending" && pendingById.has(item.approvalId);
    }
    if (item.kind === "plan") {
      // 历史里已批准/已驳回的计划即使审批列表还在，也不能再当作待审批顶到最上面
      return Boolean(
        item.approvalId &&
          pendingById.has(item.approvalId) &&
          (item.reviewStatus === "pending" || !item.reviewStatus)
      );
    }
    return false;
  };

  const pendingItems = turn.items.filter(isPendingItem);
  const queuedItems = turn.items.filter(
    (it): it is Extract<TimelineItem, { kind: "queued" }> => it.kind === "queued"
  );
  const processItems = turn.items.filter(
    (it) => it.kind !== "finished" && it.kind !== "queued" && !isPendingItem(it)
  );

  // 与桌面端一致：思考与执行过程默认收成一行，仅用户主动展开时铺开
  const processOpen = manualOpen ?? false;

  const liveStatusLabel = useMemo(() => {
    if (!timeline.loaded && isLastTurn) return "正在同步任务进展…";
    if (turnStatus === "queued") return "任务排队中，等待执行槽位…";
    if (latestPhase && runningNode) return `${runningNode.title} · ${latestPhase}`;
    if (activeThinking && runningNode) return `正在思考 · ${runningNode.title}`;
    if (runningNode) {
      return isSystemNodeId(runningNode.id) ? "正在思考并拆解执行计划…" : `正在执行 · ${runningNode.title}`;
    }
    return "正在思考并拆解任务…";
  }, [activeThinking, isLastTurn, latestPhase, runningNode, timeline.loaded, turnStatus]);

  const collapsedSummary = useMemo(() => {
    const parts: string[] = [];
    if (workNodes.length > 0) parts.push(`已完成 ${completedWorkCount}/${workNodes.length} 个步骤`);
    else if (allNodes.length > 0) parts.push(`已执行 ${allNodes.length} 个阶段`);
    if (allPhases.length > 0) parts.push(`${allPhases.length} 项过程操作`);
    if (parts.length === 0) {
      return turnStatus === "completed" ? "思考与执行已完成" : turnStatus === "cancelled" ? "执行已取消" : "执行已中止";
    }
    return parts.join(" · ");
  }, [allNodes.length, allPhases.length, completedWorkCount, turnStatus, workNodes.length]);

  const hasSubstantiveProcess = useMemo(() => {
    if (workNodes.length > 1) return true;
    if (allPhases.length > 0 || Boolean(activeThinking)) return true;
    for (const item of processItems) {
      if (item.kind === "approval" || item.kind === "job" || item.kind === "worktree" || item.kind === "vision") {
        return true;
      }
      if (item.kind === "plan" && item.reviewStatus) return true;
    }
    return allNodes.some((n) => n.status === "failed" && Boolean(n.output.trim()));
  }, [workNodes.length, allPhases.length, activeThinking, processItems, allNodes]);

  const showProcess = isRunning || hasSubstantiveProcess || (!timeline.loaded && isLastTurn);
  const turnFollowUp = useMemo(() => getTurnFollowUp(timeline, turn.round), [timeline, turn.round]);
  const activeInput = isLastTurn && rawStatus === "waiting_input" && timeline.input?.round === turn.round
    ? timeline.input
    : undefined;
  const showFollowUpCard = Boolean(
    isFinished &&
    turnFollowUp &&
    rawStatus !== "waiting_input" &&
    rawStatus !== "cancelled" &&
    rawStatus !== "interrupted" &&
    !(isLastTurn && (pendingItems.length > 0 || activeInput))
  );

  return (
    <section className="flex flex-col gap-3">
      {/* 用户消息气泡 */}
      {turn.prompt.trim() && (
        <div className="flex flex-col items-end gap-1">
          {turn.round > 1 && <span className="text-[11px] text-muted-foreground">第 {turn.round} 轮追问</span>}
          <div className="max-w-[86%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-surface px-4 py-2.5 text-sm leading-6 text-foreground">
            {turn.prompt}
          </div>
        </div>
      )}

      {/* 可折叠思考与执行过程 */}
      {showProcess && (
        <div className={processOpen ? "overflow-hidden rounded-xl border border-border bg-surface/60" : "flex flex-col"}>
          <button
            type="button"
            onClick={() => setManualOpen(!processOpen)}
            aria-expanded={processOpen}
            className={
              processOpen
                ? "flex w-full items-center gap-2 border-b border-border/70 px-3 py-2 text-left text-xs text-muted-foreground hover:bg-surface"
                : "inline-flex w-fit max-w-full items-center gap-1.5 rounded-lg border border-border bg-surface/70 px-2.5 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground"
            }
          >
            {isRunning ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            ) : (
              <Brain className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="min-w-0 truncate font-medium text-foreground/85">
              {isRunning ? liveStatusLabel : collapsedSummary}
            </span>
            {workNodes.length > 0 && isRunning && (
              <span className="shrink-0 rounded-full bg-background px-1.5 py-0.5 text-[10px] tabular-nums">
                {completedWorkCount}/{workNodes.length}
              </span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-0.5 text-[11px] text-muted-foreground">
              <span>{processOpen ? "收起" : "查看过程"}</span>
              {processOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            </span>
          </button>

          {processOpen && (
            <div className="flex flex-col gap-2.5 p-3">
              {/* 实时思考流 */}
              {isRunning && activeThinking && (
                <div className="rounded-lg border border-border/70 bg-background px-3 py-2">
                  <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                    <Sparkles className="h-3 w-3" />
                    <span>思考过程</span>
                  </div>
                  <div className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
                    {activeThinking}
                  </div>
                </div>
              )}

              {/* 实时阶段进展 */}
              {isRunning && allPhases.length > 0 && (
                <div className="flex flex-col gap-1 rounded-lg border border-border/70 bg-background px-3 py-2">
                  <div className="text-[11px] font-medium text-muted-foreground">阶段进展</div>
                  {allPhases.slice(-6).map((entry, idx) => (
                    <div key={`${entry.phase}_${idx}`} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      {entry.active ? (
                        <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                      ) : (
                        <Check className="h-3 w-3 shrink-0 text-emerald-600" />
                      )}
                      <span className="min-w-0 truncate">{entry.phase}</span>
                    </div>
                  ))}
                </div>
              )}

              {processItems.length === 0 && (
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span>{turnStatus === "queued" ? "排队等待执行槽位…" : "主控专家正在理解需求并规划执行步骤…"}</span>
                </div>
              )}

              {processItems.map((item) => (
                <ProcessRow
                  key={item.key}
                  item={item}
                  timeline={timeline}
                  pendingById={pendingById}
                  busy={busy}
                  onResolveApproval={onResolveApproval}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* 待审批卡片始终可见 */}
      {pendingItems.map((item) => (
        <ProcessRow
          key={item.key}
          item={item}
          timeline={timeline}
          pendingById={pendingById}
          busy={busy}
          onResolveApproval={onResolveApproval}
        />
      ))}

      {/* 最终回复 Markdown */}
      {isFinished && finalResult && (
        <div className="text-sm leading-7 text-foreground">
          <MarkdownMessage content={finalResult} />
        </div>
      )}

      {/* 失败摘要 */}
      {isFinished && turnStatus === "failed" && errorSummary && (
        <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{errorSummary}</span>
        </div>
      )}

      {finishItem?.receiptSummary && (turnStatus !== "completed" || !showProcess || /PR |任务分支|请先核对|请人工核对|请检查/.test(finishItem.receiptSummary)) && (
        <div className="break-words text-xs tabular-nums text-muted-foreground">{finishItem.receiptSummary}</div>
      )}

      {activeInput && onReplyInput ? (
        <RemoteInputCard
          input={activeInput}
          disabled={!peerOnline || busy}
          onSubmit={onReplyInput}
        />
      ) : turnStatus === "waiting_input" ? (
        <div className="text-center text-xs text-muted-foreground">{isLastTurn ? "等待你的回答" : "已提出问题"}</div>
      ) : finishItem && (!finalResult || finishItem.status !== "completed") && (
        <div className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
          {finishItem.status === "completed" ? (
            <CircleCheck className="h-3.5 w-3.5 text-emerald-600" />
          ) : finishItem.status === "cancelled" || finishItem.status === "interrupted" ? (
            <CircleSlash className="h-3.5 w-3.5" />
          ) : (
            <CircleAlert className="h-3.5 w-3.5 text-destructive" />
          )}
          <span>
            {finishItem.status === "completed"
              ? "本轮任务已完成"
              : finishItem.status === "cancelled"
                ? "任务已取消"
                : finishItem.status === "interrupted"
                  ? "任务已中断"
                  : "任务执行失败，请展开过程查看详情"}
          </span>
        </div>
      )}

      {/* 阶段完成摘要与上下文下一步提示（Codex 风格） */}
      {showFollowUpCard && turnFollowUp && (
        <RemoteStageFollowUpCard
          followUp={turnFollowUp}
          turnStatus={turnStatus}
          interactive={isLastTurn}
          disabled={!peerOnline || busy}
          onSend={onSendFollowUp}
          onFill={onFillFollowUp}
        />
      )}

      {/* 排队中的追问 */}
      {queuedItems.map((item) => (
        <div key={item.key} className="self-end max-w-[86%] rounded-xl border border-border bg-surface/60 px-3 py-2 text-xs">
          <div className="font-medium text-muted-foreground">已排队 · 本轮结束后执行</div>
          <div className="mt-0.5 whitespace-pre-wrap break-words text-foreground">{item.prompt}</div>
        </div>
      ))}
    </section>
  );
}

function ProcessRow({
  item,
  timeline,
  pendingById,
  busy,
  onResolveApproval
}: {
  item: TimelineItem;
  timeline: TaskTimelineState;
  pendingById: Map<string, PendingApproval>;
  busy: boolean;
  onResolveApproval: (approvalId: string, approved: boolean, feedback?: string) => Promise<void>;
}) {
  switch (item.kind) {
    case "plan": {
      const pending = item.approvalId ? pendingById.get(item.approvalId) : undefined;
      const nodes = Array.isArray(item.plan.nodes) ? item.plan.nodes : [];
      const status =
        item.reviewStatus === "pending" || !item.reviewStatus
          ? timeline.finished !== undefined
            ? "expired"
            : pending
              ? "pending"
              : item.reviewStatus ?? "pending"
          : item.reviewStatus;
      // 已处理的历史计划只留一行摘要，不再把整张计划卡片铺在过程流里
      if (status !== "pending") {
        return (
          <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-xs text-muted-foreground">
            <ListChecks className="h-3.5 w-3.5 shrink-0" />
            <span className="shrink-0">执行计划 · 第 {item.round} 轮</span>
            <span className="min-w-0 flex-1 truncate">{item.plan.goalSummary}</span>
            <span className="shrink-0">
              {status === "approved" ? "已批准" : status === "rejected" ? "已驳回" : "已过期"}
            </span>
          </div>
        );
      }
      return (
        <div className="rounded-lg border border-border bg-background p-3 text-xs">
          <div className="flex items-center justify-between gap-2 font-medium text-foreground">
            <span>执行计划（第 {item.round} 轮）</span>
            {item.reviewStatus && (
              <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] text-muted-foreground">
                {item.reviewStatus === "pending"
                  ? "待确认"
                  : item.reviewStatus === "approved"
                    ? "已批准"
                    : item.reviewStatus === "rejected"
                      ? "已驳回"
                      : "已过期"}
              </span>
            )}
          </div>
          {item.plan.goalSummary && <p className="mt-1 text-muted-foreground">{item.plan.goalSummary}</p>}
          {nodes.length > 0 && (
            <ol className="mt-2 list-inside list-decimal space-y-1 text-muted-foreground">
              {nodes.map((n) => (
                <li key={n.id}>{n.title || n.id}</li>
              ))}
            </ol>
          )}
          {pending && (
            <div className="mt-2.5 flex gap-2">
              <Button
                size="sm"
                variant="success"
                disabled={busy}
                onClick={() => void onResolveApproval(pending.approvalId, true)}
              >
                批准计划
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void onResolveApproval(pending.approvalId, false, "需要调整执行计划")}
              >
                驳回
              </Button>
            </div>
          )}
        </div>
      );
    }
    case "node": {
      const node = resolveNode(timeline, item.round, item.nodeId);
      return node ? <WebNodeCard node={node} /> : null;
    }
    case "approval": {
      if (item.actionType === "plan.review") return null;
      const live = item.status === "pending" ? pendingById.get(item.approvalId) : undefined;
      if (live) {
        return <InlineApprovalCard approval={live} busy={busy} onResolve={onResolveApproval} />;
      }
      return (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-xs text-muted-foreground">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{item.summary || item.actionType}</span>
          <span className="shrink-0">
            {item.status === "approved" ? "已允许" : item.status === "rejected" ? "已拒绝" : "已过期"}
          </span>
        </div>
      );
    }
    case "job":
      return (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-xs">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">{item.command}</code>
          <span className="shrink-0 rounded-full bg-surface px-2 py-0.5 text-[10px] text-muted-foreground">
            {item.status}
          </span>
        </div>
      );
    case "worktree":
      return (
        <div className="flex items-center justify-center gap-1.5 text-[11px] text-muted-foreground">
          <GitBranch className="h-3 w-3" />
          <span>
            工作树 {item.action}
            {item.changedFiles !== undefined ? ` · ${item.changedFiles} 个文件` : ""}
          </span>
        </div>
      );
    case "vision":
      return (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-xs text-muted-foreground">
          <FileImage className="h-3.5 w-3.5 shrink-0" />
          <span>
            已分析 {item.attachmentIds.length} 张图片：{item.summary}
          </span>
        </div>
      );
    default:
      return null;
  }
}

function InlineApprovalCard({
  approval,
  busy,
  onResolve
}: {
  approval: PendingApproval;
  busy: boolean;
  onResolve: (approvalId: string, approved: boolean, feedback?: string) => Promise<void>;
}) {
  return (
    <div className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-3 text-xs">
      <div className="flex items-center gap-1.5 font-medium text-foreground">
        <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600" />
        <span>{approval.summary}</span>
      </div>
      {approval.payload?.command && (
        <pre className="mt-2 overflow-x-auto rounded-md bg-muted px-2.5 py-1.5 font-mono text-[11px]">
          {approval.payload.command}
        </pre>
      )}
      {approval.payload?.filePath && (
        <div className="mt-1 font-mono text-[11px] text-muted-foreground">{approval.payload.filePath}</div>
      )}
      <div className="mt-2.5 flex gap-2">
        <Button size="sm" variant="success" disabled={busy} onClick={() => void onResolve(approval.approvalId, true)}>
          {approval.actionType === "terminal.complete" ? "确认并提交" : "允许"}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void onResolve(approval.approvalId, false)}>
          {approval.actionType === "terminal.complete" ? "保留草稿" : "拒绝"}
        </Button>
      </div>
    </div>
  );
}

function WebNodeCard({ node }: { node: TimelineNode }) {
  const running = node.status === "running" || node.status === "waiting_approval";
  const failed = node.status === "failed";
  const completed = node.status === "completed";
  const [manual, setManual] = useState<boolean | null>(null);
  const open = manual ?? (running || failed);
  const hasDetail = Boolean(node.output || node.thinking || node.phases.length > 0);
  // 模型正文（过滤系统状态横幅）按 Markdown 排，只有纯日志/历史弯输出才回退到等宽纯文本
  const prose = getNodeResultText(node);

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-background">
      <button
        type="button"
        disabled={!hasDetail}
        onClick={() => setManual(!open)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-surface/60 disabled:cursor-default"
      >
        {hasDetail && (open ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />)}
        {running ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
        ) : failed ? (
          <CircleAlert className="h-3.5 w-3.5 shrink-0 text-destructive" />
        ) : completed ? (
          <CircleCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
        ) : (
          <CircleSlash className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{node.title}</span>
        {node.phases.length > 0 && (
          <span className="shrink-0 rounded-full bg-surface px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {node.phases.length} 步
          </span>
        )}
        {node.expertId && <span className="shrink-0 text-[11px] text-muted-foreground">{node.expertId}</span>}
      </button>

      {open && hasDetail && (
        <div className="flex flex-col gap-2 border-t border-border/70 bg-surface/40 p-2.5 text-xs">
          {node.phases.length > 0 && (
            <div className="flex flex-col gap-1">
              {node.phases.map((phase, idx) => (
                <div key={`${phase}_${idx}`} className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <Check className="h-3 w-3 shrink-0" />
                  <span className="min-w-0 truncate">{phase}</span>
                </div>
              ))}
            </div>
          )}
          {node.thinking.trim() && (
            <div className="rounded-md border border-border/60 bg-background px-2.5 py-2">
              <div className="mb-1 flex items-center gap-1 text-[10.5px] font-medium text-muted-foreground">
                <Sparkles className="h-3 w-3" />
                <span>思考记录</span>
              </div>
              <pre className="m-0 max-h-36 overflow-y-auto whitespace-pre-wrap break-words font-sans text-[11.5px] leading-relaxed text-muted-foreground">
                {node.thinking}
              </pre>
            </div>
          )}
          {prose ? (
            <div className="max-h-56 overflow-y-auto rounded-md bg-background p-2.5 text-[12px] leading-relaxed text-foreground">
              <MarkdownMessage content={prose} />
            </div>
          ) : (
            node.output && (
              <pre className="m-0 max-h-56 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-background p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground">
                {node.output}
              </pre>
            )
          )}
        </div>
      )}
    </div>
  );
}

function RemoteStepIcon({ kind, sending }: { kind?: TimelineNextStep["kind"]; sending: boolean }) {
  if (sending) return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />;
  switch (kind) {
    case "verify":
      return <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600" />;
    case "question":
      return <CircleHelp className="h-3.5 w-3.5 shrink-0 text-amber-600" />;
    case "explore":
      return <Compass className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />;
    default:
      return <ArrowRight className="h-3.5 w-3.5 shrink-0 text-primary" />;
  }
}

function RemoteStageFollowUpCard({
  followUp,
  turnStatus,
  interactive,
  disabled,
  onSend,
  onFill
}: {
  followUp: TimelineTurnFollowUp;
  turnStatus: string;
  interactive: boolean;
  disabled: boolean;
  onSend: (prompt: string) => Promise<void>;
  onFill: (prompt: string) => void;
}) {
  const [sendingIdx, setSendingIdx] = useState<number | null>(null);
  const { stage, question, nextSteps } = followUp;
  const showStage = Boolean(stage && (interactive || stage.paused || stage.completed.length > 0));
  const showSteps = interactive && nextSteps.length > 0;
  if (!showStage && !showSteps) return null;

  const handleClick = async (step: TimelineNextStep, idx: number) => {
    if (disabled || sendingIdx !== null) return;
    setSendingIdx(idx);
    try {
      await onSend(step.prompt);
    } finally {
      setSendingIdx(null);
    }
  };

  return (
    <section className="flex flex-col gap-2.5 rounded-2xl border border-border bg-surface/75 px-3.5 py-3">
      {showStage && stage && (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {stage.paused ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                <PauseCircle className="h-3 w-3" />
                阶段完成 · 待确认下一步
              </span>
            ) : turnStatus === "failed" ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-medium text-destructive">
                当前阶段受阻
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                <CircleCheck className="h-3 w-3" />
                阶段已完成
              </span>
            )}
            <span className="min-w-0 truncate font-medium text-foreground">{stage.title}</span>
          </div>
          {stage.completed.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {stage.completed.map((item, idx) => (
                <li key={idx} className="flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground">
                  <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" />
                  <span className="min-w-0 break-words">{item}</span>
                </li>
              ))}
            </ul>
          )}
          {stage.remaining && (
            <div className="text-xs text-muted-foreground">
              <span className="font-medium text-foreground/80">后续阶段：</span>
              {stage.remaining}
            </div>
          )}
        </div>
      )}

      {showSteps && (
        <div className={showStage ? "flex flex-col gap-1.5 border-t border-border/70 pt-2.5" : "flex flex-col gap-1.5"}>
          <div className="text-xs font-medium text-muted-foreground">
            {question || "接下来希望怎么推进？"}
          </div>
          <div className="flex flex-col gap-1.5">
            {nextSteps.map((step, idx) => {
              const rowDisabled = disabled || sendingIdx !== null;
              const subtitle = step.hint || (step.prompt !== step.label && step.prompt.length <= 100 ? step.prompt : undefined);
              return (
                <div
                  key={`${step.label}_${idx}`}
                  className="flex min-w-0 items-center gap-1 rounded-xl border border-border/70 bg-background/90 transition-colors hover:border-border hover:bg-background"
                >
                  <button
                    type="button"
                    disabled={rowDisabled}
                    onClick={() => void handleClick(step, idx)}
                    title={step.prompt}
                    className="flex min-w-0 flex-1 items-start gap-2.5 px-3 py-2 text-left disabled:opacity-50"
                  >
                    <span className="mt-0.5">
                      <RemoteStepIcon kind={step.kind} sending={sendingIdx === idx} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium text-foreground">{step.label}</span>
                      {subtitle && (
                        <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{subtitle}</span>
                      )}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={rowDisabled}
                    onClick={() => onFill(step.prompt)}
                    title="填入输入框编辑"
                    aria-label={`填入输入框编辑：${step.label}`}
                    className="mr-1.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-surface hover:text-foreground disabled:opacity-40"
                  >
                    <PencilLine className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}

function RemoteInputCard({
  input,
  disabled,
  onSubmit
}: {
  input: TimelineTaskInput;
  disabled: boolean;
  onSubmit: (reply: TaskInputReply) => Promise<void>;
}) {
  const questions = useMemo(
    () =>
      input.sections.flatMap((section) =>
        section.questions.map((q) => ({
          ...q,
          summary: section.summary,
          completed: section.completed,
          remaining: section.remaining
        }))
      ),
    [input]
  );
  const [answers, setAnswers] = useState<Record<number, { choice?: number; text?: string }>>({});
  const [submitting, setSubmitting] = useState(false);

  const allAnswered =
    questions.length > 0 &&
    questions.every((q, idx) => {
      const ans = answers[idx];
      if (!ans) return false;
      if (typeof ans.choice === "number" && q.options?.[ans.choice]) return true;
      return Boolean(ans.text?.trim());
    });

  const handleSend = async () => {
    if (!allAnswered || disabled || submitting) return;
    setSubmitting(true);
    try {
      const payload: TaskInputReply = {
        requestId: input.requestId,
        round: input.round,
        answers: questions.map((_, idx) => {
          const ans = answers[idx]!;
          if (typeof ans.choice === "number") return { choice: ans.choice };
          return { text: ans.text!.trim() };
        })
      };
      await onSubmit(payload);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="flex flex-col gap-3 rounded-2xl border border-primary/30 bg-surface p-3.5">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
        <CircleHelp className="h-4 w-4 text-primary" />
        <span>需要你确认下一步</span>
      </div>
      {questions.map((q, qIdx) => {
        const current = answers[qIdx];
        const useCustom = !q.options?.length || (current !== undefined && current.choice === undefined);
        return (
          <div key={qIdx} className="flex flex-col gap-2">
            {q.summary && <div className="text-xs leading-relaxed text-muted-foreground">{q.summary}</div>}
            {q.completed && q.completed.length > 0 && (
              <div className="rounded-lg bg-background/80 px-2.5 py-2 text-xs">
                <div className="mb-1 font-medium text-foreground">本阶段已完成</div>
                <ul className="m-0 list-disc pl-4 text-muted-foreground">
                  {q.completed.map((item, i) => <li key={i}>{item}</li>)}
                </ul>
                {q.remaining && <div className="mt-1 text-muted-foreground">后续阶段：{q.remaining}</div>}
              </div>
            )}
            <div className="text-xs font-medium leading-relaxed text-foreground">
              {questions.length > 1 ? `${qIdx + 1}/${questions.length} · ` : ""}{q.question}
            </div>
            {q.recommendation && (
              <div className="flex items-start gap-1.5 text-xs text-muted-foreground">
                <Lightbulb className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>建议：{q.recommendation}</span>
              </div>
            )}
            {q.options && q.options.length > 0 && (
              <div className="flex flex-col gap-1.5">
                {q.options.map((opt, optIdx) => {
                  const selected = current?.choice === optIdx;
                  return (
                    <button
                      key={optIdx}
                      type="button"
                      disabled={disabled || submitting}
                      onClick={() => setAnswers((prev) => ({ ...prev, [qIdx]: { choice: optIdx } }))}
                      className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                        selected
                          ? "border-primary bg-primary/10 font-medium text-foreground"
                          : "border-border bg-background hover:bg-surface"
                      }`}
                    >
                      <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-current text-[10px]">
                        {selected ? <Check className="h-2.5 w-2.5" /> : optIdx + 1}
                      </span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap">{opt}</span>
                    </button>
                  );
                })}
                <button
                  type="button"
                  disabled={disabled || submitting}
                  onClick={() => setAnswers((prev) => ({ ...prev, [qIdx]: { text: prev[qIdx]?.text ?? "" } }))}
                  className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                    useCustom
                      ? "border-primary bg-primary/10 font-medium text-foreground"
                      : "border-border bg-background hover:bg-surface"
                  }`}
                >
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-current text-[10px]">
                    {q.options.length + 1}
                  </span>
                  <span>其他回答</span>
                </button>
              </div>
            )}
            {useCustom && (
              <textarea
                rows={2}
                disabled={disabled || submitting}
                value={current?.text ?? ""}
                onChange={(e) => setAnswers((prev) => ({ ...prev, [qIdx]: { text: e.target.value } }))}
                placeholder="输入你的回答…"
                className="w-full resize-none rounded-xl border border-input bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
            )}
          </div>
        );
      })}
      <div className="flex justify-end">
        <Button size="sm" disabled={!allAnswered || disabled || submitting} onClick={() => void handleSend()}>
          {submitting ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
          提交回答并继续
        </Button>
      </div>
    </section>
  );
}
