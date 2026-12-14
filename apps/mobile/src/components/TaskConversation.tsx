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
  getNodeResultText,
  groupTimelineTurns,
  isSystemNodeId,
  isTurnFinished,
  normalizeTurnStatus,
  type TaskTimelineState,
  type TimelineItem,
  type TimelineNode,
  type TimelineTurnGroup
} from "../lib/task-timeline";
import type { PendingApproval } from "../lib/types";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, pressScale, radius, spacing, typeScale } from "../theme/tokens";
import { ApprovalCard } from "./ApprovalCard";
import { Markdown } from "./Markdown";
import { PlanReviewCard } from "./PlanReviewCard";
import { Pill, PressableScale } from "./ui";

const MAX_COLLAPSED_OUTPUT = 2600;

export function TaskConversation({
  initialPrompt,
  taskStatus,
  timeline,
  approvals,
  busy,
  taskTerminal = false,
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
 * - 审批：待人工审批卡片（含计划审批）始终置顶可见，不被折叠隐藏；已处理的一律收成单行摘要；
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
    isLastTurn && !finishItem && !taskTerminal && (taskStatus === "running" || taskStatus === "queued");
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
  const { plain: finalResult } = useMemo(() => extractTurnResult(workNodes), [workNodes]);
  const errorSummary = useMemo(
    () => (turnStatus === "failed" ? extractTurnError(allNodes) : ""),
    [allNodes, turnStatus]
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

  const isItemPendingApproval = (item: TimelineItem): boolean => {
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
  }, [allNodes.length, allPhases.length, completedWorkCount, turnStatus, workNodes.length]);

  const showProcessBlock = isRunning || processItems.length > 0 || (!timeline.loaded && isLastTurn);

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
        <View
          style={[
            processOpen ? styles.processCard : styles.processCollapsedWrap,
            processOpen && { borderColor: theme.border, backgroundColor: theme.bgSubtle }
          ]}
        >
          <PressableScale
            accessibilityLabel={processOpen ? "收起思考与执行过程" : "查看思考与执行过程"}
            onPress={() => setManualProcessOpen(!processOpen)}
            scaleTo={pressScale.subtle}
            style={[
              processOpen ? styles.processHeaderOpen : styles.processHeaderCollapsed,
              processOpen
                ? { borderBottomColor: theme.border }
                : { backgroundColor: theme.bgSubtle, borderColor: theme.border }
            ]}
          >
            {isRunning ? (
              <ActivityIndicator size="small" color={theme.textSecondary} style={styles.spinner} />
            ) : (
              <Brain size={14} color={theme.textSecondary} strokeWidth={2} />
            )}
            <Text style={[styles.processTitle, { color: theme.text }]} numberOfLines={1}>
              {isRunning ? liveStatusLabel : collapsedSummaryLabel}
            </Text>
            {workNodes.length > 0 && isRunning ? (
              <View style={[styles.countBadge, { backgroundColor: theme.bg }]}>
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
            <View style={styles.processBody}>
              {/* 实时思考过程 */}
              {isRunning && activeThinking ? (
                <View style={[styles.subPanel, { backgroundColor: theme.bg, borderColor: theme.border }]}>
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
                <View style={[styles.subPanel, { backgroundColor: theme.bg, borderColor: theme.border }]}>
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
              {processItems.length === 0 ? (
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
                  onResolveApproval={onResolveApproval}
                  onResolvePlan={onResolvePlan}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* 待审批项：始终暴露在主对话流中，不受过程折叠影响 */}
      {pendingItems.map((item) => (
        <ProcessTimelineItem
          key={item.key}
          item={item}
          timeline={timeline}
          pendingById={pendingById}
          busy={busy}
          taskTerminal={taskTerminal}
          onResolveApproval={onResolveApproval}
          onResolvePlan={onResolvePlan}
        />
      ))}

      {/* 最终结果区域：Markdown 渲染 */}
      {isFinished && finalResult ? (
        <View style={styles.finalResult}>
          <Markdown content={finalResult} />
        </View>
      ) : null}

      {/* 失败摘要提示（避免失败原因被折叠隐藏） */}
      {isFinished && turnStatus === "failed" && errorSummary ? (
        <View style={[styles.errorBanner, { backgroundColor: theme.redBg, borderColor: theme.red }]}>
          <CircleAlert size={15} color={theme.red} strokeWidth={2} />
          <Text style={[styles.errorBannerText, { color: theme.red }]} selectable>
            {errorSummary}
          </Text>
        </View>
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
          style={[styles.queued, { borderColor: theme.border, backgroundColor: theme.bgSubtle }]}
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
  onResolveApproval,
  onResolvePlan
}: {
  item: TimelineItem;
  timeline: TaskTimelineState;
  pendingById: Map<string, PendingApproval>;
  busy: boolean;
  taskTerminal: boolean;
  onResolveApproval: (id: string, approved: boolean, feedback?: string) => void;
  onResolvePlan: (approvalId: string, approved: boolean, feedback?: string) => void;
}) {
  const { theme } = useTheme();

  switch (item.kind) {
    case "plan": {
      const pendingApproval = item.approvalId ? pendingById.get(item.approvalId) : undefined;
      const terminal = taskTerminal || timeline.finished !== undefined;
      const status =
        item.reviewStatus === "approved" || item.reviewStatus === "rejected"
          ? item.reviewStatus
          : terminal
            ? "expired"
            : pendingApproval
              ? "pending"
              : item.reviewStatus ?? "pending";
      // 已处理的历史计划不再铺满整张审批卡片，过程流里只留一行摘要
      if (status !== "pending") {
        return (
          <PlanSummaryRow goal={item.plan.goalSummary ?? ""} round={item.round} status={status} />
        );
      }
      return (
        <PlanReviewCard
          plan={item.plan as never}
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
      return node ? <NodeCard node={node} /> : null;
    }
    case "approval": {
      if (item.actionType === "plan.review") return null;
      const live = pendingById.get(item.approvalId);
      const isPending = item.status === "pending" && live && !taskTerminal && timeline.finished === undefined;
      // 已允许/已拒绝的卡片默认收成一行，避免远程查看时满屏“已允许”；需要看命令或补丁时再点开
      if (!isPending) return <ResolvedApprovalRow item={item} />;
      const approval = live ?? {
        approvalId: item.approvalId,
        taskId: "",
        actionType: item.actionType,
        summary: item.summary,
        payload: item.payload,
        createdAt: item.seq
      };
      return (
        <ApprovalCard
          approval={approval}
          busy={busy}
          resolved={null}
          onResolve={(approved, feedback) => onResolveApproval(item.approvalId, approved, feedback)}
        />
      );
    }
    case "job":
      return (
        <View style={[styles.job, { borderColor: theme.border, backgroundColor: theme.bg }]}>
          <Terminal size={14} color={theme.textTertiary} />
          <Text style={[styles.jobCommand, { color: theme.textSecondary }]} numberOfLines={3}>
            {item.command}
          </Text>
          <Pill
            label={item.status}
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
        <View style={[styles.vision, { borderColor: theme.border, backgroundColor: theme.bg }]}>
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
      <View style={[styles.userBubble, { backgroundColor: theme.userBubble }]}>
        <Text style={[styles.userText, { color: theme.userBubbleText }]} selectable>
          {text}
        </Text>
      </View>
    </View>
  );
}

function NodeCard({ node }: { node: TimelineNode }) {
  const { theme } = useTheme();
  const running = node.status === "running" || node.status === "waiting_approval";
  const failed = node.status === "failed";
  const completed = node.status === "completed";

  const [manual, setManual] = useState<boolean | null>(null);
  const autoOpen = running || failed;
  const expanded = manual ?? autoOpen;

  const color = failed ? theme.red : completed ? theme.green : running ? theme.blue : theme.textTertiary;
  const output = node.output ?? "";
  const thinking = node.thinking?.trim() ?? "";
  const hasDetail = Boolean(output || thinking || node.phases.length > 0);
  // 模型正文（过滤系统状态横幅）按 Markdown 排，只有纯日志/历史弯输出才回退到等宽纯文本
  const prose = getNodeResultText(node);
  const shownProse =
    prose.length > MAX_COLLAPSED_OUTPUT ? prose.slice(-MAX_COLLAPSED_OUTPUT) : prose;
  const shownOutput =
    output.length > MAX_COLLAPSED_OUTPUT ? output.slice(-MAX_COLLAPSED_OUTPUT) : output;

  return (
    <View style={[styles.node, { borderColor: theme.border, backgroundColor: theme.bg }]}>
      <PressableScale
        accessibilityLabel={`步骤：${node.title}`}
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
            <View style={[styles.phasePill, { backgroundColor: theme.bgSubtle }]}>
              <Text style={[styles.phasePillText, { color: theme.textTertiary }]}>
                {node.phases.length} 步
              </Text>
            </View>
          ) : null}
        </View>
      </PressableScale>

      {node.expertId ? (
        <Text style={[styles.nodeMeta, { color: theme.textTertiary }]}>
          {node.expertId} · {node.status}
          {node.truncated ? " · 仅保留最近输出" : ""}
        </Text>
      ) : null}

      {expanded && hasDetail ? (
        <View style={styles.nodeDetail}>
          {node.phases.length > 0 ? (
            <View style={[styles.nodeSubBox, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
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
            <View style={[styles.nodeSubBox, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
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
            <View style={[styles.output, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
              <Markdown content={shownProse} />
              {prose.length > MAX_COLLAPSED_OUTPUT ? (
                <Text style={[styles.outputHint, { color: theme.textTertiary }]}>
                  仅显示末尾 {MAX_COLLAPSED_OUTPUT} 字符
                </Text>
              ) : null}
            </View>
          ) : shownOutput ? (
            <View style={[styles.output, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
              <Text style={[styles.outputText, { color: theme.textSecondary }]} selectable>
                {shownOutput}
              </Text>
              {output.length > MAX_COLLAPSED_OUTPUT ? (
                <Text style={[styles.outputHint, { color: theme.textTertiary }]}>
                  仅显示末尾 {MAX_COLLAPSED_OUTPUT} 字符
                </Text>
              ) : null}
            </View>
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

/** 已允许/已拒绝等已处理审批：过程流里只占一行，点开后才展开完整卡片（命令/补丁/审阅意见） */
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
        onPress={() => setOpen(!open)}
        scaleTo={pressScale.subtle}
        style={[styles.approvalRow, { borderColor: theme.border, backgroundColor: theme.bg }]}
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
    <View style={[styles.approvalRow, { borderColor: theme.border, backgroundColor: theme.bg }]}>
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
    borderRadius: 20,
    borderBottomRightRadius: radius.xs,
    paddingHorizontal: spacing.m + 4,
    paddingVertical: spacing.m - 1
  },
  userText: { ...typeScale.body, lineHeight: 22 },
  processCard: {
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden"
  },
  processCollapsedWrap: {
    alignSelf: "flex-start",
    maxWidth: "100%"
  },
  processHeaderOpen: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: spacing.m,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  processHeaderCollapsed: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth
  },
  processTitle: {
    ...typeScale.footnote,
    fontWeight: "600",
    flexShrink: 1
  },
  countBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.pill
  },
  countBadgeText: {
    fontSize: 10.5,
    fontWeight: "600"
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
    padding: spacing.m,
    gap: spacing.s + 2
  },
  subPanel: {
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s + 2,
    gap: 6
  },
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
  errorBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.s,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m
  },
  errorBannerText: {
    ...typeScale.footnote,
    flex: 1,
    lineHeight: 19
  },
  queued: {
    alignSelf: "flex-end",
    maxWidth: "88%",
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m,
    gap: 4
  },
  queuedLabel: { ...typeScale.caption, fontWeight: "600" },
  node: {
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m,
    gap: 6
  },
  nodeHead: { flexDirection: "row", alignItems: "center", gap: 6 },
  nodeTitle: { ...typeScale.footnote, fontWeight: "600", flex: 1 },
  phasePill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.pill
  },
  phasePillText: {
    fontSize: 10.5,
    fontWeight: "500"
  },
  nodeMeta: { ...typeScale.caption, fontWeight: "400" },
  nodeDetail: { gap: spacing.s },
  approvalRowWrap: { gap: 0 },
  approvalRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.m,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s
  },
  approvalRowLabel: { ...typeScale.footnote, fontWeight: "600" },
  approvalRowSummary: { ...typeScale.footnote, flex: 1 },
  nodeSubBox: {
    borderRadius: radius.s,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.s,
    gap: 4
  },
  nodePhaseText: {
    fontSize: 11.5,
    lineHeight: 17,
    flex: 1
  },
  output: {
    borderRadius: radius.s,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.s,
    gap: 4
  },
  outputText: { fontFamily: monoFont, fontSize: 11.5, lineHeight: 17 },
  outputHint: { ...typeScale.caption, fontWeight: "400" },
  systemRow: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6 },
  systemText: { ...typeScale.caption, fontWeight: "400", flexShrink: 1, lineHeight: 17 },
  vision: {
    flexDirection: "row",
    gap: spacing.s,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.m,
    padding: spacing.m
  },
  job: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.m,
    padding: spacing.m
  },
  jobCommand: { flex: 1, fontFamily: monoFont, fontSize: 11 },
  finished: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: spacing.xs
  },
  finishedText: { ...typeScale.footnote, fontWeight: "600" }
});
