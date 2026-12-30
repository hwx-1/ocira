import { useMemo, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleSlash,
  FileImage,
  GitBranch,
  ListChecks,
  ShieldCheck,
  Sparkles,
  Terminal
} from "lucide-react-native";
import {
  extractTurnError,
  extractTurnResult,
  getFinalAnswer,
  getNodeResultText,
  groupTimelineTurns,
  isSystemNodeId,
  isTurnFinished,
  normalizeTurnStatus,
  type TaskTimelineState,
  type TimelineItem,
  type TimelineNode,
  type TimelineTurnGroup
} from "./task-timeline";
import { jobStatusLabel } from "../lib/format";
import type { PendingApproval } from "../lib/types";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, pressScale, radius, spacing, typeScale } from "../theme/tokens";
import { ApprovalCard } from "./ApprovalCard";
import { Markdown } from "../components/Markdown";
import { PlanReviewCard } from "./PlanReviewCard";
import { Appear, Pill, PressableScale } from "../components/ui";

const MAX_COLLAPSED_OUTPUT = 2600;

export function TaskConversation({
  initialPrompt,
  taskStatus,
  timeline,
  approvals,
  busy,
  taskTerminal = false,
  readOnly = false,
  floatingApprovals = false,
  onResolveApproval,
  onResolvePlan
}: {
  initialPrompt?: string;
  taskStatus?: string;
  timeline: TaskTimelineState;
  approvals: PendingApproval[];
  busy: boolean;
  /** 列表摘要中的终态；即使历史里缺少 task.finished 事件，也不能继续显示可操作的待审批。 */
  taskTerminal?: boolean;
  /** Snapshot routes must never expose a live decision or imply an active connection. */
  readOnly?: boolean;
  /** 为 true 时待审批项交由页面底部 FloatingApprovalDock 悬浮展示，不再穿插在滚动对话流里。 */
  floatingApprovals?: boolean;
  onResolveApproval: (id: string, approved: boolean, feedback?: string) => void;
  onResolvePlan: (approvalId: string, approved: boolean, feedback?: string) => void;
}) {
  const pendingById = useMemo(
    () => new Map(approvals.map((approval) => [approval.approvalId, approval])),
    [approvals]
  );

  const turns = useMemo(
    () => groupTimelineTurns(initialPrompt ?? "", timeline.items),
    [initialPrompt, timeline.items]
  );

  return (
    <View style={styles.container}>
      {turns.map((turn, idx) => (
        <TurnSection
          key={turn.key}
          turn={turn}
          isLastTurn={idx === turns.length - 1}
          taskStatus={taskStatus}
          timeline={timeline}
          pendingById={pendingById}
          busy={busy}
          taskTerminal={taskTerminal}
          readOnly={readOnly}
          floatingApprovals={floatingApprovals}
          onResolveApproval={onResolveApproval}
          onResolvePlan={onResolvePlan}
        />
      ))}
    </View>
  );
}

function resolveNode(timeline: TaskTimelineState, round: number, nodeId: string): TimelineNode | undefined {
  return (
    timeline.nodes[`${round}:${nodeId}`] ??
    Object.values(timeline.nodes).find((entry) => entry.id === nodeId && entry.round === round)
  );
}

/**
 * Qoder / Codex 风格单轮对话块：
 * - 顶部：本轮用户消息气泡；
 * - 中间：「思考与执行过程」默认收成一行（运行中在折叠行里显示实时进展，点开才铺开阶段进展与节点详情）；
 * - 审批：待人工审批项（含计划审批）始终置顶可见，不被折叠隐藏；已处理的一律收成单行摘要；
 * - 底部：Markdown 渲染的干净最终回复。
 */
function TurnSection({
  turn,
  isLastTurn,
  taskStatus,
  timeline,
  pendingById,
  busy,
  taskTerminal,
  readOnly,
  floatingApprovals,
  onResolveApproval,
  onResolvePlan
}: {
  turn: TimelineTurnGroup;
  isLastTurn: boolean;
  taskStatus?: string;
  timeline: TaskTimelineState;
  pendingById: Map<string, PendingApproval>;
  busy: boolean;
  taskTerminal: boolean;
  readOnly: boolean;
  floatingApprovals: boolean;
  onResolveApproval: (id: string, approved: boolean, feedback?: string) => void;
  onResolvePlan: (approvalId: string, approved: boolean, feedback?: string) => void;
}) {
  const { theme } = useTheme();
  const [manualProcessOpen, setManualProcessOpen] = useState<boolean | null>(null);

  const finishItem = useMemo(
    () =>
      [...turn.items]
        .reverse()
        .find((item): item is Extract<TimelineItem, { kind: "finished" }> => item.kind === "finished"),
    [turn.items]
  );

  const isRunning =
    !readOnly && isLastTurn && !finishItem && !taskTerminal && (taskStatus === "running" || taskStatus === "queued");
  const rawStatus = finishItem ? finishItem.status : isLastTurn && taskStatus ? taskStatus : "completed";
  // 远程查看时状态可能是 interrupted 等非常规终态：除 running/queued 外一律按已结束处理（对齐桌面端），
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
    () => getFinalAnswer(timeline, turn.round) || (turnStatus === "failed" ? "" : extractTurnResult(workNodes).plain),
    [timeline, turn.round, turnStatus, workNodes]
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

  const liveDecision = (id: string) => {
    const approval = pendingById.get(id);
    return Boolean(approval && (!approval.status || approval.status === "pending"));
  };

  const isItemPendingApproval = (item: TimelineItem): boolean => {
    if (taskTerminal || timeline.finished !== undefined) return false;
    if (item.kind === "approval" && item.actionType !== "plan.review") {
      return item.status === "pending" && liveDecision(item.approvalId);
    }
    if (item.kind === "plan") {
      // 历史里已批准/已驳回的计划即使审批列表还在，也不能再当作待审批顶到最上面
      return Boolean(
        item.approvalId &&
          liveDecision(item.approvalId) &&
          (item.reviewStatus === "pending" || !item.reviewStatus)
      );
    }
    return false;
  };

  const pendingItems = turn.items.filter(isItemPendingApproval);
  const queuedItems = turn.items.filter(
    (item): item is Extract<TimelineItem, { kind: "queued" }> => item.kind === "queued"
  );
  const processItems = turn.items.filter(
    (item) => item.kind !== "finished" && item.kind !== "queued" && !isItemPendingApproval(item)
  );

  // 与桌面端一致：思考与执行过程默认收成一行（运行中在折叠行里显示实时进展），只在用户主动点开时铺开。
  const processOpen = manualProcessOpen ?? false;

  const liveStatusLabel = useMemo(() => {
    if (!timeline.loaded && isLastTurn) return "正在同步任务进展…";
    if (turnStatus === "queued") return "任务排队中，等待执行槽位…";
    if (latestPhase && runningNode) return `${runningNode.title} · ${latestPhase}`;
    if (activeThinking && runningNode) return `正在思考 · ${runningNode.title}`;
    if (runningNode) {
      if (isSystemNodeId(runningNode.id)) return "正在思考并拆解执行计划…";
      return `正在执行 · ${runningNode.title}`;
    }
    return "正在思考并拆解任务…";
  }, [activeThinking, isLastTurn, latestPhase, runningNode, timeline.loaded, turnStatus]);

  const collapsedSummaryLabel = useMemo(() => {
    if (readOnly && !isFinished) return "执行记录 · 上次同步";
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
      return turnStatus === "completed"
        ? "思考与执行已完成"
        : turnStatus === "cancelled"
          ? "执行已取消"
          : "执行已中止";
    }
    return parts.join(" · ");
  }, [allNodes.length, allPhases.length, completedWorkCount, isFinished, readOnly, turnStatus, workNodes.length]);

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

  const showProcessBlock = isRunning || hasSubstantiveProcess || (!timeline.loaded && isLastTurn);

  return (
    <View style={styles.turn}>
      {/* 用户指令气泡 */}
      {turn.prompt.trim() ? (
        <UserBubble
          text={turn.prompt}
          meta={turn.round > 1 ? `第 ${turn.round} 轮追问` : undefined}
        />
      ) : null}

      {/* 可折叠的思考与执行过程区块 */}
      {showProcessBlock ? (
        <View>
          <PressableScale
            accessibilityLabel={isRunning ? liveStatusLabel : collapsedSummaryLabel}
            accessibilityState={{ expanded: processOpen }}
            accessibilityHint={processOpen ? "收起执行过程" : "查看执行过程"}
            onPress={() => setManualProcessOpen(!processOpen)}
            scaleTo={pressScale.subtle}
            style={[styles.processHeader, theme.monochrome ? { borderWidth: 0, paddingHorizontal: 0, minHeight: 44 } : { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}
          >
            {isRunning ? (
              <ActivityIndicator size="small" color={theme.thinkingAccent} style={styles.spinner} />
            ) : (
              <Brain size={14} color={theme.textSecondary} strokeWidth={2} />
            )}
            <Text style={[styles.processTitle, { color: isRunning ? theme.thinkingAccent : theme.text }]} numberOfLines={1}>
              {isRunning ? liveStatusLabel : collapsedSummaryLabel}
            </Text>
            {workNodes.length > 0 && isRunning ? (
              <View>
                <Text style={[styles.countBadgeText, { color: theme.textSecondary }]}>
                  {completedWorkCount}/{workNodes.length}
                </Text>
              </View>
            ) : null}
            <View style={styles.processToggle}>
              <Text style={[styles.processToggleText, { color: theme.textTertiary }]}>
                {processOpen ? "收起" : "查看过程"}
              </Text>
              {processOpen ? (
                <ChevronDown size={14} color={theme.textTertiary} strokeWidth={2} />
              ) : (
                <ChevronRight size={14} color={theme.textTertiary} strokeWidth={2} />
              )}
            </View>
          </PressableScale>

          {processOpen ? (
            <Appear offset={4} style={[styles.processBody, { borderLeftColor: theme.borderStrong }]}>
              {/* 实时思考过程 */}
              {isRunning && activeThinking ? (
                <View style={styles.subPanel}>
                  <View style={styles.subPanelHead}>
                    <Sparkles size={12} color={theme.textTertiary} strokeWidth={2} />
                    <Text style={[styles.subPanelTitle, { color: theme.textTertiary }]}>思考过程</Text>
                  </View>
                  <ScrollView style={styles.thinkingScroll} nestedScrollEnabled>
                    <Text style={[styles.thinkingText, { color: theme.textSecondary }]} selectable>
                      {activeThinking}
                    </Text>
                  </ScrollView>
                </View>
              ) : null}

              {/* 实时阶段进展（工具调用链） */}
              {isRunning && allPhases.length > 0 ? (
                <View style={styles.subPanel}>
                  <Text style={[styles.subPanelTitle, { color: theme.textTertiary }]}>阶段进展</Text>
                  <View style={styles.phaseList}>
                    {allPhases.slice(-6).map((entry, idx) => (
                      <View key={`${entry.phase}_${idx}`} style={styles.phaseRow}>
                        {entry.active ? (
                          <ActivityIndicator size="small" color={theme.textSecondary} style={styles.miniSpinner} />
                        ) : (
                          <Check size={12} color={theme.green} strokeWidth={2.2} />
                        )}
                        <Text style={[styles.phaseText, { color: theme.textSecondary }]} numberOfLines={1}>
                          {entry.phase}
                        </Text>
                      </View>
                    ))}
                  </View>
                </View>
              ) : null}

              {/* 等待首个事件时的提示 */}
              {isRunning && processItems.length === 0 ? (
                <View style={styles.waitingRow}>
                  <ActivityIndicator size="small" color={theme.textTertiary} style={styles.miniSpinner} />
                  <Text style={[styles.waitingText, { color: theme.textTertiary }]}>
                    {turnStatus === "queued"
                      ? "排队等待执行槽位…"
                      : "主控专家正在理解需求并规划执行步骤…"}
                  </Text>
                </View>
              ) : null}

              {/* 完整过程时间线节点 */}
              {processItems.map((item) => (
                <ProcessTimelineItem
                  key={item.key}
                  item={item}
                  timeline={timeline}
                  pendingById={pendingById}
                  busy={busy}
                  taskTerminal={taskTerminal}
                  readOnly={readOnly}
                  onResolveApproval={onResolveApproval}
                  onResolvePlan={onResolvePlan}
                />
              ))}
            </Appear>
          ) : null}
        </View>
      ) : null}

      {/* 待审批项：启用悬浮 Dock 时交由底部悬浮卡片展示，否则内联暴露在主对话流中 */}
      {!floatingApprovals ? pendingItems.map((item) => (
        <ProcessTimelineItem
          key={item.key}
          item={item}
          timeline={timeline}
          pendingById={pendingById}
          busy={busy}
          taskTerminal={taskTerminal}
          readOnly={readOnly}
          onResolveApproval={onResolveApproval}
          onResolvePlan={onResolvePlan}
        />
      )) : null}

      {/* 最终结果区域：Markdown 渲染 */}
      {isFinished && finalResult ? (
        <View style={styles.finalResult}>
          <Markdown content={finalResult} />
        </View>
      ) : null}

      {/* 失败摘要提示（避免失败原因被折叠隐藏） */}
      {isFinished && turnStatus === "failed" && errorSummary ? (
        <View accessibilityRole="alert" style={styles.errorBanner}>
          <CircleAlert size={15} color={theme.red} strokeWidth={2} />
          <Text style={[styles.errorBannerText, { color: theme.red }]} selectable>
            {errorSummary}
          </Text>
        </View>
      ) : null}

      {finishItem?.receiptSummary && (turnStatus !== "completed" || !showProcessBlock || /PR |任务分支|请先核对|请检查/.test(finishItem.receiptSummary)) ? (
        <Text style={[styles.finishedText, { color: theme.textTertiary }]} selectable>{finishItem.receiptSummary}</Text>
      ) : null}

      {/* 本轮结束状态行 */}
      {turnStatus === "waiting_input" ? (
        <Text style={[styles.finishedText, { color: theme.textTertiary }]}>{isLastTurn ? "等待你的回答" : "已提出问题"}</Text>
      ) : finishItem && (!finalResult || finishItem.status !== "completed") ? (
        <FinishedRow status={finishItem.status} />
      ) : null}

      {/* 排队中的追问 */}
      {queuedItems.map((item) => (
        <View
          key={item.key}
          style={styles.queued}
        >
          <Text style={[styles.queuedLabel, { color: theme.textTertiary }]}>已排队 · 本轮结束后执行</Text>
          <Text style={[styles.userText, { color: theme.textSecondary }]}>{item.prompt}</Text>
        </View>
      ))}
    </View>
  );
}

function ProcessTimelineItem({
  item,
  timeline,
  pendingById,
  busy,
  taskTerminal,
  readOnly,
  onResolveApproval,
  onResolvePlan
}: {
  item: TimelineItem;
  timeline: TaskTimelineState;
  pendingById: Map<string, PendingApproval>;
  busy: boolean;
  taskTerminal: boolean;
  readOnly: boolean;
  onResolveApproval: (id: string, approved: boolean, feedback?: string) => void;
  onResolvePlan: (approvalId: string, approved: boolean, feedback?: string) => void;
}) {
  const { theme } = useTheme();

  switch (item.kind) {
    case "plan": {
      const pendingApproval = item.approvalId ? pendingById.get(item.approvalId) : undefined;
      const terminal = taskTerminal || timeline.finished !== undefined;
      const status = item.reviewStatus && item.reviewStatus !== "pending"
        ? item.reviewStatus
        : pendingApproval?.status && pendingApproval.status !== "pending"
          ? pendingApproval.status
          : terminal && item.reviewStatus === "pending"
            ? "expired"
            : pendingApproval && !terminal ? "pending" : item.reviewStatus;
      // 已处理的历史计划不再铺满整张审批项，过程流里只留一行摘要
      if (status !== "pending") {
        return (
          <PlanSummaryRow goal={item.plan.goalSummary ?? ""} round={item.round} status={status} />
        );
      }
      return (
        <PlanReviewCard
          plan={pendingApproval?.payload?.plan ?? item.plan}
          readOnly={readOnly || !pendingApproval || terminal}
          round={item.round}
          status={status}
          feedback={item.feedback}
          busy={busy}
          onResolve={(approved, feedback) => {
            if (item.approvalId) onResolvePlan(item.approvalId, approved, feedback);
          }}
        />
      );
    }
    case "node": {
      const node = resolveNode(timeline, item.round, item.nodeId);
      return node ? <NodeDetails node={node} readOnly={readOnly || taskTerminal || timeline.finished !== undefined} /> : null;
    }
    case "approval": {
      if (item.actionType === "plan.review") return null;
      const live = pendingById.get(item.approvalId);
      const isPending = item.status === "pending" && live && (!live.status || live.status === "pending")
        && !taskTerminal && timeline.finished === undefined;
      if (!isPending) {
        const status = item.status === "pending" && live?.status ? live.status : item.status;
        return <ResolvedApprovalRow item={{ ...item, status }} />;
      }
      return (
        <ApprovalCard
          approval={live}
          readOnly={readOnly}
          busy={busy}
          resolved={null}
          onResolve={(approved, feedback) => onResolveApproval(item.approvalId, approved, feedback)}
        />
      );
    }
    case "job":
      return (
        <View style={styles.job}>
          <Terminal size={14} color={theme.textTertiary} />
          <Text style={[styles.jobCommand, { color: theme.textSecondary }]} numberOfLines={3}>
            {item.command}
          </Text>
          <Pill
            label={jobStatusLabel(item.status)}
            tone={item.status === "completed" ? "green" : item.status === "failed" ? "red" : "neutral"}
          />
        </View>
      );
    case "worktree":
      return (
        <View style={styles.systemRow}>
          <GitBranch size={13} color={theme.textTertiary} />
          <Text style={[styles.systemText, { color: theme.textTertiary }]}>
            工作树 {item.action}
            {item.changedFiles !== undefined ? ` · ${item.changedFiles} 个文件` : ""}
          </Text>
        </View>
      );
    case "vision":
      return (
        <View style={styles.vision}>
          <FileImage size={14} color={theme.blue} />
          <Text style={[styles.systemText, { color: theme.textSecondary }]}>
            已分析 {item.attachmentIds.length} 张图片：{item.summary}
          </Text>
        </View>
      );
    default:
      return null;
  }
}

function UserBubble({ text, meta }: { text: string; meta?: string }) {
  const { theme } = useTheme();
  return (
    <View style={styles.userWrap}>
      {meta ? <Text style={[styles.userMeta, { color: theme.textTertiary }]}>{meta}</Text> : null}
      <View style={[styles.userBubble, { backgroundColor: theme.userBubble, borderColor: theme.userBubbleBorder }]}>
        <Text style={[styles.userText, { color: theme.userBubbleText }]} selectable>
          {text}
        </Text>
      </View>
    </View>
  );
}

const NODE_LABELS: Record<string, string> = {
  pending: "待执行", ready: "就绪", running: "执行中", waiting_approval: "待审批",
  awaiting_approval: "待审批", completed: "已完成", failed: "失败", skipped: "已跳过",
  cancelled: "已取消", interrupted: "已中断"
};

function NodeDetails({ node, readOnly }: { node: TimelineNode; readOnly: boolean }) {
  const { theme } = useTheme();
  const running = !readOnly && (node.status === "running" || node.status === "waiting_approval");
  const failed = node.status === "failed";
  const completed = node.status === "completed";

  const [manual, setManual] = useState<boolean | null>(null);
  const [showAll, setShowAll] = useState(false);
  const autoOpen = running || failed;
  const expanded = manual ?? autoOpen;

  const color = failed ? theme.red : completed ? theme.green : running ? theme.blue : theme.textTertiary;
  const output = node.output ?? "";
  const thinking = node.thinking?.trim() ?? "";
  const hasDetail = Boolean(output || thinking || node.phases.length > 0);
  // 模型正文（过滤系统状态横幅）按 Markdown 排，只有纯日志/历史弯输出才回退到等宽纯文本
  const prose = getNodeResultText(node);
  const shownProse =
    !showAll && prose.length > MAX_COLLAPSED_OUTPUT ? prose.slice(-MAX_COLLAPSED_OUTPUT) : prose;
  const shownOutput =
    !showAll && output.length > MAX_COLLAPSED_OUTPUT ? output.slice(-MAX_COLLAPSED_OUTPUT) : output;

  return (
    <View style={styles.node}>
      <PressableScale
        accessibilityLabel={`步骤：${node.title}`}
        accessibilityState={{ expanded: expanded && hasDetail }}
        disabled={!hasDetail}
        onPress={() => setManual(!expanded)}
        scaleTo={pressScale.subtle}
      >
        <View style={styles.nodeHead}>
          {hasDetail ? (
            expanded ? (
              <ChevronDown size={14} color={theme.textTertiary} />
            ) : (
              <ChevronRight size={14} color={theme.textTertiary} />
            )
          ) : null}
          {running ? (
            <ActivityIndicator size="small" color={color} style={styles.miniSpinner} />
          ) : failed ? (
            <CircleAlert size={14} color={color} />
          ) : completed ? (
            <CircleCheck size={14} color={color} />
          ) : (
            <CircleSlash size={14} color={color} />
          )}
          <Text style={[styles.nodeTitle, { color: theme.text }]} numberOfLines={2}>
            {node.title}
          </Text>
          {node.phases.length > 0 ? (
            <View>
              <Text style={[styles.phasePillText, { color: theme.textTertiary }]}>
                {node.phases.length} 步
              </Text>
            </View>
          ) : null}
        </View>
      </PressableScale>

      {node.expertId ? (
        <Text style={[styles.nodeMeta, { color: theme.textTertiary }]}>
          {node.expertId} · {NODE_LABELS[node.status] ?? node.status}
          {node.truncated ? " · 仅保留最近输出" : ""}
        </Text>
      ) : null}

      {expanded && hasDetail ? (
        <View style={styles.nodeDetail}>
          {node.phases.length > 0 ? (
            <View style={styles.nodeSubBox}>
              {node.phases.map((phase, idx) => (
                <View key={`${phase}_${idx}`} style={styles.phaseRow}>
                  <Check size={11} color={theme.textTertiary} strokeWidth={2} />
                  <Text style={[styles.nodePhaseText, { color: theme.textSecondary }]} numberOfLines={2}>
                    {phase}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {thinking ? (
            <View style={styles.nodeSubBox}>
              <View style={styles.subPanelHead}>
                <Sparkles size={11} color={theme.textTertiary} strokeWidth={2} />
                <Text style={[styles.subPanelTitle, { color: theme.textTertiary }]}>思考记录</Text>
              </View>
              <Text style={[styles.thinkingText, { color: theme.textSecondary }]} selectable>
                {thinking}
              </Text>
            </View>
          ) : null}

          {shownProse ? (
            <View style={styles.output}>
              <Markdown content={shownProse} />

            </View>
          ) : shownOutput ? (
            <View style={styles.output}>
              <Text style={[styles.outputText, { color: theme.textSecondary }]} selectable>
                {shownOutput}
              </Text>

            </View>
          ) : null}
          {(prose || output).length > MAX_COLLAPSED_OUTPUT ? (
            <PressableScale accessibilityState={{ expanded: showAll }} onPress={() => setShowAll(!showAll)} style={styles.expandOutput}>
              <Text style={[styles.outputHint, { color: theme.blue }]}>{showAll ? "只看末尾" : "展开完整输出"}</Text>
            </PressableScale>
          ) : null}
        </View>
      ) : running && !hasDetail ? (
        <Text style={[styles.waitingText, { color: theme.textTertiary }]}>等待模型输出…</Text>
      ) : null}
    </View>
  );
}

function FinishedRow({ status }: { status: string }) {
  const { theme } = useTheme();
  const completed = status === "completed";
  const cancelled = status === "cancelled";
  const interrupted = status === "interrupted";
  return (
    <View style={styles.finished}>
      {completed ? (
        <Check size={14} color={theme.green} />
      ) : cancelled || interrupted ? (
        <CircleSlash size={14} color={theme.textTertiary} />
      ) : (
        <CircleAlert size={14} color={theme.red} />
      )}
      <Text
        style={[
          styles.finishedText,
          { color: completed ? theme.green : cancelled || interrupted ? theme.textTertiary : theme.red }
        ]}
      >
        {completed
          ? "本轮任务已完成"
          : cancelled
            ? "任务已取消"
            : interrupted
              ? "本轮已中断（桌面端重启或离线）"
              : "任务执行失败，请查看失败节点"}
      </Text>
    </View>
  );
}

/** 已允许/已拒绝等已处理审批：过程流里只占一行，点开后才展开完整记录（命令/补丁/审阅意见） */
function ResolvedApprovalRow({ item }: { item: Extract<TimelineItem, { kind: "approval" }> }) {
  const { theme } = useTheme();
  const [open, setOpen] = useState(false);
  const label = item.status === "approved" ? "已允许" : item.status === "rejected" ? "已拒绝" : "已失效";
  const color = item.status === "approved" ? theme.green : item.status === "rejected" ? theme.red : theme.textTertiary;
  const hasDetail = Boolean(
    item.payload?.command || item.payload?.filePath || item.payload?.unifiedDiff || item.feedback
  );
  const approval: PendingApproval = {
    approvalId: item.approvalId,
    taskId: "",
    actionType: item.actionType,
    summary: item.summary,
    payload: item.payload,
    createdAt: item.seq
  };

  return (
    <View style={styles.approvalRowWrap}>
      <PressableScale
        accessibilityLabel={`${label}：${item.summary || item.actionType}`}
        disabled={!hasDetail}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        scaleTo={pressScale.subtle}
        style={styles.approvalRow}
      >
        {item.status === "approved" ? (
          <ShieldCheck size={13} color={color} strokeWidth={2} />
        ) : (
          <CircleSlash size={13} color={color} strokeWidth={2} />
        )}
        <Text style={[styles.approvalRowLabel, { color }]}>{label}</Text>
        <Text style={[styles.approvalRowSummary, { color: theme.textSecondary }]} numberOfLines={1}>
          {item.summary || item.actionType}
        </Text>
        {hasDetail ? (
          open ? (
            <ChevronDown size={13} color={theme.textTertiary} />
          ) : (
            <ChevronRight size={13} color={theme.textTertiary} />
          )
        ) : null}
      </PressableScale>
      {open && hasDetail ? (
        <ApprovalCard
          approval={approval}
          resolved={{
            approved: item.status === "approved",
            feedback: item.feedback,
            auto: item.auto,
            expired: item.status === "expired" || item.status === "pending"
          }}
          onResolve={() => undefined}
        />
      ) : null}
    </View>
  );
}

/** 已处理的历史计划：只留一行目标摘要，不再把整张计划审批卡铺在过程流里 */
function PlanSummaryRow({
  goal,
  round,
  status
}: {
  goal: string;
  round?: number;
  status?: "pending" | "approved" | "rejected" | "expired";
}) {
  const { theme } = useTheme();
  const label =
    status === "approved" ? "已允许" : status === "rejected" ? "已驳回" : status === "expired" ? "已失效" : "已制定";
  const color = status === "approved" ? theme.green : status === "rejected" ? theme.red : theme.textTertiary;
  return (
    <View style={styles.approvalRow}>
      <ListChecks size={13} color={theme.textTertiary} strokeWidth={2} />
      <Text style={[styles.approvalRowLabel, { color: theme.textSecondary }]}>
        执行计划{round ? ` · 第 ${round} 轮` : ""}
      </Text>
      <Text style={[styles.approvalRowSummary, { color: theme.textTertiary }]} numberOfLines={1}>
        {goal.trim()}
      </Text>
      <Text style={[styles.approvalRowLabel, { color }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: spacing.xl },
  turn: { gap: spacing.m },
  userWrap: { alignItems: "flex-end", gap: 4 },
  userMeta: { ...typeScale.caption, fontWeight: "400" },
  userBubble: {
    maxWidth: "86%",
    borderRadius: 18,
    borderBottomRightRadius: radius.xs,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m + 2,
    paddingVertical: spacing.s + 2
  },
  userText: { ...typeScale.body, lineHeight: 22 },
  processHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    minHeight: 40,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth
  },
  processTitle: {
    ...typeScale.footnote,
    fontWeight: "600",
    flexShrink: 1
  },
  countBadgeText: {
    fontFamily: monoFont,
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"]
  },
  processToggle: {
    marginLeft: "auto",
    flexDirection: "row",
    alignItems: "center",
    gap: 2
  },
  processToggleText: {
    fontSize: 11.5,
    fontWeight: "500"
  },
  processBody: {
    gap: spacing.m,
    marginTop: spacing.s,
    marginLeft: spacing.s + 2,
    paddingLeft: spacing.m,
    paddingBottom: spacing.xs,
    borderLeftWidth: 1.5
  },
  subPanel: { gap: spacing.s },
  subPanelHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5
  },
  subPanelTitle: {
    fontSize: 11.5,
    fontWeight: "600"
  },
  thinkingScroll: {
    maxHeight: 160
  },
  thinkingText: {
    fontSize: 12.5,
    lineHeight: 19
  },
  phaseList: {
    gap: 5
  },
  phaseRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6
  },
  phaseText: {
    fontSize: 12,
    lineHeight: 18,
    flex: 1
  },
  waitingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 2
  },
  waitingText: {
    ...typeScale.caption,
    fontWeight: "400"
  },
  spinner: {
    transform: [{ scale: 0.72 }]
  },
  miniSpinner: {
    transform: [{ scale: 0.65 }]
  },
  finalResult: {
    paddingHorizontal: 2
  },
  errorBanner: { flexDirection: "row", alignItems: "flex-start", gap: spacing.s, paddingVertical: spacing.s },
  errorBannerText: { ...typeScale.footnote, flex: 1, lineHeight: 19 },
  queued: { alignSelf: "flex-end", maxWidth: "88%", gap: 4 },
  queuedLabel: { ...typeScale.caption, fontWeight: "600" },
  node: { gap: 4 },
  nodeHead: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44 },
  nodeTitle: { ...typeScale.callout, fontWeight: "600", flex: 1 },
  phasePillText: { ...typeScale.caption, fontWeight: "500" },
  nodeMeta: { ...typeScale.caption, fontWeight: "400", paddingLeft: spacing.xl },
  nodeDetail: { gap: spacing.m, paddingLeft: spacing.xl, paddingTop: spacing.xs },
  approvalRowWrap: { gap: 0 },
  approvalRow: { flexDirection: "row", alignItems: "center", gap: spacing.s, minHeight: 44 },
  approvalRowLabel: { ...typeScale.footnote, fontWeight: "600" },
  approvalRowSummary: { ...typeScale.footnote, flex: 1 },
  nodeSubBox: { gap: 4 },
  nodePhaseText: { ...typeScale.footnote, flex: 1 },
  output: { gap: 4 },
  outputText: { fontFamily: monoFont, fontSize: 12, lineHeight: 18 },
  expandOutput: { justifyContent: "center", minHeight: 44 },
  outputHint: { ...typeScale.footnote, fontWeight: "500" },
  systemRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  systemText: { ...typeScale.footnote, fontWeight: "400", flexShrink: 1 },
  vision: { flexDirection: "row", gap: spacing.s, paddingVertical: spacing.s },
  job: { flexDirection: "row", alignItems: "center", gap: spacing.s, paddingVertical: spacing.s },
  jobCommand: { flex: 1, fontFamily: monoFont, fontSize: 12 },
  finished: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: spacing.xs
  },
  finishedText: { ...typeScale.footnote, fontWeight: "600" }
});
