import { StyleSheet, Text, View } from "react-native";
import { FileCode, ShieldCheck, Terminal } from "lucide-react-native";
import { actionTypeLabel, formatRelativeTime } from "../lib/format";
import type { PendingApproval } from "../lib/types";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, radius, spacing, typeScale } from "../theme/tokens";
import { DiffView } from "./DiffView";
import { PlanSteps } from "./PlanReviewCard";
import { Button, Pill } from "../components/ui";

/** 统一 Action Gate 决策门卡片：3pt 左侧状态色条 + 等宽命令/补丁证据槽 + 均衡双按钮 */
export function ApprovalCard({
  approval, busy, onResolve, resolved, readOnly
}: {
  approval: PendingApproval;
  busy?: boolean;
  onResolve: (approved: boolean, feedback?: string) => void;
  resolved?: { approved: boolean; feedback?: string; auto?: boolean; expired?: boolean } | null;
  readOnly?: boolean;
}) {
  const { theme } = useTheme();
  const payload = approval.payload;
  const status = resolved
    ? resolved.expired ? "expired" : resolved.approved ? "approved" : "rejected"
    : approval.status ?? "pending";
  const pending = status === "pending";
  const label = pending ? (readOnly ? "待审批 · 只读" : "待审批") : status === "expired" ? "已失效" : status === "approved" ? "已允许" : "已拒绝";
  const tone = pending ? "amber" : status === "approved" ? "green" : status === "rejected" ? "red" : "neutral";
  const railColor = pending ? theme.amber : status === "approved" ? theme.green : status === "rejected" ? theme.red : theme.textTertiary;
  const action = approval.actionType === "plan.review" ? "执行计划" : actionTypeLabel(approval.actionType);
  const context = [
    payload?.frontApp,
    payload?.rootPath || payload?.rootName,
    payload?.keys,
    typeof payload?.x === "number" && typeof payload?.y === "number" ? `坐标 ${payload.x}, ${payload.y}` : null,
    payload?.direction ? `${payload.direction === "down" ? "向下" : "向上"}滚动 ${payload.amount ?? ""}` : null
  ].filter(Boolean).join(" · ");

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: theme.bgSubtle,
          borderColor: pending ? theme.amberBorder : theme.border
        },
        theme.monochrome && { backgroundColor: "transparent", borderRadius: 0, paddingHorizontal: 0,
          borderWidth: 0, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.border }
      ]}
    >
      {!theme.monochrome && <View style={[styles.rail, { backgroundColor: railColor }]} />}
      <View style={styles.header}>
        <ShieldCheck size={17} color={railColor} strokeWidth={2} />
        <View style={styles.headerText}>
          <Text style={[styles.actionTitle, { color: theme.text }]}>{action}</Text>
          {approval.createdAt > 1e12 ? (
            <Text style={[styles.actionMeta, { color: theme.textTertiary }]}>{formatRelativeTime(approval.createdAt)}</Text>
          ) : null}
        </View>
        <Pill label={`${resolved?.auto ? "自动 · " : ""}${label}`} tone={tone} />
      </View>
      {approval.summary && approval.summary !== payload?.plan?.goalSummary ? (
        <Text selectable style={[styles.summary, { color: theme.text }]}>{approval.summary}</Text>
      ) : null}
      {context ? <Text selectable style={[styles.summary, { color: theme.textSecondary }]}>{context}</Text> : null}
      {payload?.reason && payload.reason !== approval.summary ? (
        <Text selectable style={[styles.summary, { color: theme.textSecondary }]}>{payload.reason}</Text>
      ) : null}
      {payload?.text ? (
        <View style={[styles.monoWell, { backgroundColor: theme.bg, borderColor: theme.border }]}>
          <Text selectable style={[styles.commandText, { color: theme.text }]}>{payload.text}</Text>
        </View>
      ) : null}
      {payload?.command ? (
        <View style={[styles.monoWell, { backgroundColor: theme.bg, borderColor: theme.border }]}>
          <Terminal size={15} color={theme.textTertiary} strokeWidth={2} style={styles.wellIcon} />
          <Text selectable style={[styles.commandText, styles.grow, { color: theme.text }]}>{payload.command}</Text>
        </View>
      ) : null}
      {payload?.filePath ? (
        <View style={[styles.monoWell, { backgroundColor: theme.bg, borderColor: theme.border }]}>
          <FileCode size={15} color={theme.textTertiary} strokeWidth={2} style={styles.wellIcon} />
          <Text selectable style={[styles.commandText, styles.grow, { color: theme.textSecondary }]}>{payload.filePath}</Text>
        </View>
      ) : null}
      {payload?.unifiedDiff ? <DiffView diff={payload.unifiedDiff} maxHeight={220} /> : null}
      {payload?.plan ? <PlanSteps plan={payload.plan} /> : null}
      {resolved?.feedback ? (
        <Text style={[styles.summary, { color: theme.textSecondary }]}>审阅意见：{resolved.feedback}</Text>
      ) : null}
      {pending && !readOnly ? (
        <View style={styles.actions}>
          <Button label={approval.actionType === "terminal.complete" ? "保留草稿" : "拒绝"} accessibilityLabel={`拒绝：${action}`} variant="secondary" size="sm" onPress={() => onResolve(false)} disabled={busy} style={styles.grow} />
          <Button label={approval.actionType === "terminal.complete" ? "确认并提交" : "允许"} accessibilityLabel={`允许：${action}`} size="sm" onPress={() => onResolve(true)} disabled={busy} style={styles.grow} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    paddingLeft: spacing.m + 4,
    paddingRight: spacing.m,
    paddingVertical: spacing.m,
    gap: spacing.s,
    overflow: "hidden"
  },
  rail: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 3
  },
  grow: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  headerText: { flex: 1, gap: 1 },
  actionTitle: { ...typeScale.callout, fontWeight: "600" },
  actionMeta: { ...typeScale.caption, fontWeight: "400" },
  summary: { ...typeScale.footnote, lineHeight: 19 },
  monoWell: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.s,
    borderRadius: radius.s,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.s + 2,
    paddingVertical: spacing.s
  },
  wellIcon: { marginTop: 2 },
  commandText: { fontFamily: monoFont, fontSize: 12.5, lineHeight: 18 },
  actions: { flexDirection: "row", gap: spacing.s, marginTop: spacing.xs }
});
