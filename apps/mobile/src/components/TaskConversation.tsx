import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleSlash,
  FileImage,
  GitBranch,
  Loader2,
  Terminal
} from "lucide-react-native";
import type { TaskTimelineState, TimelineNode } from "../lib/task-timeline";
import type { PendingApproval } from "../lib/types";
import { formatTime } from "../lib/format";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, radius, spacing, typeScale } from "../theme/tokens";
import { ApprovalCard } from "./ApprovalCard";
import { DiffView } from "./DiffView";
import { PlanReviewCard } from "./PlanReviewCard";
import { Pill, PressableScale, toneColors } from "./ui";

const MAX_COLLAPSED_OUTPUT = 2600;

export function TaskConversation({
  timeline,
  approvals,
  busy,
  taskTerminal = false,
  readOnly = false,
  onResolveApproval,
  onResolvePlan
}: {
  timeline: TaskTimelineState;
  approvals: PendingApproval[];
  busy: boolean;
  /** 列表摘要中的终态；即使历史里缺少 task.finished 事件，也不能继续显示可操作的待审批。 */
  taskTerminal?: boolean;
  /** 云端历史只读：保留审批状态与内容，隐藏操作按钮。 */
  readOnly?: boolean;
  onResolveApproval: (id: string, approved: boolean, feedback?: string) => void;
  onResolvePlan: (approvalId: string, approved: boolean, feedback?: string) => void;
}) {
  const { theme } = useTheme();
  const pendingById = new Map(approvals.map((approval) => [approval.approvalId, approval]));

  return (
    <View style={styles.container}>
      {timeline.items.map((item) => {
        switch (item.kind) {
          case "follow_up":
            return <UserBubble key={item.key} text={item.prompt} meta={`第 ${item.round} 轮指令`} />;
          case "queued":
            return (
              <View key={item.key} style={[styles.queued, { borderColor: theme.border, backgroundColor: theme.bgSubtle }]}>
                <Text style={[styles.queuedLabel, { color: theme.textTertiary }]}>已排队 · 本轮结束后执行</Text>
                <Text style={[styles.userText, { color: theme.textSecondary }]}>{item.prompt}</Text>
              </View>
            );
          case "plan": {
            const approval = item.approvalId ? pendingById.get(item.approvalId) : undefined;
            // 云端详情会传入全部历史审批；只有仍待处理的实时记录才能覆盖事件中的最终状态。
            const pendingApproval = approval?.status === "pending" || approval?.status === undefined
              ? approval
              : undefined;
            const terminal = taskTerminal || timeline.finished !== undefined;
            const finalApprovalStatus =
              approval?.status === "approved" || approval?.status === "rejected" || approval?.status === "expired"
                ? approval.status
                : null;
            const status = finalApprovalStatus ?? (terminal && (item.reviewStatus === "pending" || pendingApproval)
              ? "expired"
              : pendingApproval
                ? "pending"
                : item.reviewStatus);
            return (
              <PlanReviewCard
                key={item.key}
                plan={item.plan as never}
                round={item.round}
                status={status}
                feedback={item.feedback}
                busy={busy}
                readOnly={readOnly}
                onResolve={(approved, feedback) => {
                  if (item.approvalId) onResolvePlan(item.approvalId, approved, feedback);
                }}
              />
            );
          }
          case "node": {
            const node = timeline.nodes[`${item.round}:${item.nodeId}`] ?? Object.values(timeline.nodes).find((entry) => entry.id === item.nodeId && entry.round === item.round);
            return node ? <NodeCard key={item.key} node={node} /> : null;
          }
          case "approval": {
            // 计划审批由上方 PlanReviewCard 承载，避免同一决定出现两套按钮。
            if (item.actionType === "plan.review") return null;
            const live = pendingById.get(item.approvalId);
            const approval = live ?? {
              approvalId: item.approvalId,
              taskId: "",
              actionType: item.actionType,
              summary: item.summary,
              payload: item.payload,
              createdAt: item.seq
            };
            const pendingDecision = item.status === "pending" && !taskTerminal && timeline.finished === undefined;
            const finalStatus = live?.status;
            const hasFinalDecision = finalStatus === "approved" || finalStatus === "rejected" || finalStatus === "expired";
            const unresolved = pendingDecision && !hasFinalDecision && (Boolean(live) || readOnly);
            const resolvedApproved = hasFinalDecision ? finalStatus === "approved" : item.status === "approved";
            const resolvedExpired = finalStatus === "expired" ||
              item.status === "expired" ||
              (item.status === "pending" && (taskTerminal || timeline.finished !== undefined));
            return (
              <ApprovalCard
                key={item.key}
                approval={approval}
                busy={busy}
                readOnly={readOnly}
                resolved={unresolved ? null : {
                  approved: resolvedApproved,
                  feedback: item.feedback,
                  auto: item.auto,
                  expired: resolvedExpired
                }}
                onResolve={(approved, feedback) => onResolveApproval(item.approvalId, approved, feedback)}
              />
            );
          }
          case "job":
            return (
              <View key={item.key} style={[styles.job, { borderColor: theme.border, backgroundColor: theme.bgSubtle }]}>
                <Terminal size={14} color={theme.textTertiary} />
                <Text style={[styles.jobCommand, { color: theme.textSecondary }]} numberOfLines={3}>{item.command}</Text>
                <Pill label={item.status} tone={item.status === "completed" ? "green" : item.status === "failed" ? "red" : "neutral"} />
              </View>
            );
          case "worktree":
            return (
              <View key={item.key} style={styles.systemRow}>
                <GitBranch size={13} color={theme.textTertiary} />
                <Text style={[styles.systemText, { color: theme.textTertiary }]}>
                  工作树 {item.action}{item.changedFiles !== undefined ? ` · ${item.changedFiles} 个文件` : ""}
                </Text>
              </View>
            );
          case "vision":
            return (
              <View key={item.key} style={[styles.vision, { borderColor: theme.border }]}>
                <FileImage size={14} color={theme.blue} />
                <Text style={[styles.systemText, { color: theme.textSecondary }]}>
                  已分析 {item.attachmentIds.length} 张图片：{item.summary}
                </Text>
              </View>
            );
          case "finished":
            return <FinishedRow key={item.key} status={item.status} />;
          default:
            return null;
        }
      })}
    </View>
  );
}

function UserBubble({ text, meta }: { text: string; meta?: string }) {
  const { theme } = useTheme();
  return (
    <View style={styles.userWrap}>
      {meta ? <Text style={[styles.userMeta, { color: theme.textTertiary }]}>{meta}</Text> : null}
      <View style={[styles.userBubble, { backgroundColor: theme.accent }]}>
        <Text style={[styles.userText, { color: theme.accentContrast }]}>{text}</Text>
      </View>
    </View>
  );
}

function NodeCard({ node }: { node: TimelineNode }) {
  const { theme } = useTheme();
  const running = node.status === "running" || node.status === "waiting_approval";
  const failed = node.status === "failed";
  const completed = node.status === "completed";
  // 首次运行自动展开，完成/失败后自动收起；用户手动切换过就不再被状态更新覆盖。
  const userToggledRef = useRef(false);
  const [expanded, setExpanded] = useState(running);
  useEffect(() => {
    if (userToggledRef.current) return;
    setExpanded(running);
  }, [running]);
  const toggleExpanded = () => {
    userToggledRef.current = true;
    setExpanded((value) => !value);
  };
  const color = failed ? theme.red : completed ? theme.green : running ? theme.blue : theme.textTertiary;
  const output = node.output ?? "";
  const shouldCollapse = output.length > MAX_COLLAPSED_OUTPUT && !expanded;
  const shown = shouldCollapse ? output.slice(-MAX_COLLAPSED_OUTPUT) : output;
  const canExpand = output.length > MAX_COLLAPSED_OUTPUT;

  return (
    <View style={[styles.node, { borderColor: theme.border, backgroundColor: theme.bg }]}>
      <PressableScale accessibilityLabel={`步骤：${node.title}`} onPress={() => canExpand && toggleExpanded()}>
        <View style={styles.nodeHead}>
          {running ? <Loader2 size={15} color={color} /> : failed ? <CircleAlert size={15} color={color} /> : completed ? <CircleCheck size={15} color={color} /> : <CircleSlash size={15} color={color} />}
          <Text style={[styles.nodeTitle, { color: theme.text }]} numberOfLines={2}>{node.title}</Text>
          <View style={styles.flex} />
          {canExpand ? (expanded ? <ChevronDown size={15} color={theme.textTertiary} /> : <ChevronRight size={15} color={theme.textTertiary} />) : null}
        </View>
      </PressableScale>
      <Text style={[styles.nodeMeta, { color: theme.textTertiary }]}>{node.expertId} · {node.status}{node.truncated ? " · 仅保留最近输出" : ""}</Text>
      {shown ? (
        <View style={[styles.output, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
          <Text style={[styles.outputText, { color: theme.textSecondary }]}>{shown}</Text>
          {shouldCollapse ? <Text style={[styles.outputHint, { color: theme.textTertiary }]}>展开查看完整保留输出（当前显示末尾 {MAX_COLLAPSED_OUTPUT} 字符）</Text> : null}
        </View>
      ) : running ? (
        <Text style={[styles.waiting, { color: theme.textTertiary }]}>等待模型输出…</Text>
      ) : null}
    </View>
  );
}

function FinishedRow({ status }: { status: string }) {
  const { theme } = useTheme();
  const completed = status === "completed";
  const cancelled = status === "cancelled";
  return (
    <View style={styles.finished}>
      {completed ? <Check size={15} color={theme.green} /> : cancelled ? <CircleSlash size={15} color={theme.textTertiary} /> : <CircleAlert size={15} color={theme.red} />}
      <Text style={[styles.finishedText, { color: completed ? theme.green : cancelled ? theme.textTertiary : theme.red }]}>
        {completed ? "本轮任务已完成" : cancelled ? "任务已取消" : "任务执行失败，请查看失败节点"}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: spacing.m },
  flex: { flex: 1 },
  userWrap: { alignItems: "flex-end", gap: 4 },
  userMeta: { ...typeScale.caption, fontWeight: "400" },
  userBubble: { maxWidth: "88%", borderRadius: radius.xl, borderBottomRightRadius: radius.xs, paddingHorizontal: spacing.m + 2, paddingVertical: spacing.s + 2 },
  userText: { ...typeScale.body, lineHeight: 22 },
  queued: { alignSelf: "flex-end", maxWidth: "88%", borderRadius: radius.l, borderWidth: StyleSheet.hairlineWidth, padding: spacing.m, gap: 4 },
  queuedLabel: { ...typeScale.caption, fontWeight: "600" },
  node: { borderRadius: radius.l, borderWidth: StyleSheet.hairlineWidth, padding: spacing.m, gap: 6 },
  nodeHead: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  nodeTitle: { ...typeScale.footnote, fontWeight: "700", flex: 1 },
  nodeMeta: { ...typeScale.caption, fontWeight: "400" },
  output: { borderRadius: radius.m, borderWidth: StyleSheet.hairlineWidth, padding: spacing.s, gap: 4 },
  outputText: { fontFamily: monoFont, fontSize: 11.5, lineHeight: 17 },
  outputHint: { ...typeScale.caption, fontWeight: "400" },
  waiting: { ...typeScale.caption, fontWeight: "400" },
  systemRow: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6 },
  systemText: { ...typeScale.caption, fontWeight: "400", flexShrink: 1, lineHeight: 17 },
  vision: { flexDirection: "row", gap: spacing.s, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.m, padding: spacing.m },
  job: { flexDirection: "row", alignItems: "center", gap: spacing.s, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.m, padding: spacing.m },
  jobCommand: { flex: 1, fontFamily: monoFont, fontSize: 11 },
  finished: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingVertical: spacing.s },
  finishedText: { ...typeScale.footnote, fontWeight: "600" }
});
