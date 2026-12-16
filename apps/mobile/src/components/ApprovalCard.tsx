import { StyleSheet, Text, View } from "react-native";
import { FileCode, ShieldCheck, Terminal } from "lucide-react-native";
import { actionTypeLabel, formatRelativeTime } from "../lib/format";
import type { PendingApproval } from "../lib/types";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, spacing, typeScale } from "../theme/tokens";
import { DiffView } from "./DiffView";
import { PlanSteps } from "./PlanReviewCard";
import { Button } from "./ui";

/** A flat decision row. Command, path and diff stay visible before either action. */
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
  const tint = pending ? theme.amber : status === "approved" ? theme.green : theme.textSecondary;
  const action = approval.actionType === "plan.review" ? "执行计划" : actionTypeLabel(approval.actionType);
  const context = [
    payload?.frontApp,
    payload?.rootPath || payload?.rootName,
    payload?.keys,
    typeof payload?.x === "number" && typeof payload.y === "number" ? `坐标 ${payload.x}, ${payload.y}` : null,
    payload?.direction ? `${payload.direction === "down" ? "向下" : "向上"}滚动 ${payload.amount ?? ""}` : null
  ].filter(Boolean).join(" · ");
  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <ShieldCheck size={19} color={tint} strokeWidth={2} />
        <View style={styles.headerText}>
          <Text style={[styles.actionTitle, { color: theme.text }]}>{action}</Text>
          {approval.createdAt > 1e12 ? (
            <Text style={[styles.actionMeta, { color: theme.textSecondary }]}>{formatRelativeTime(approval.createdAt)}</Text>
          ) : null}
        </View>
        <Text style={[styles.status, { color: tint }]}>{resolved?.auto ? "自动 · " : ""}{label}</Text>
      </View>
      {approval.summary && approval.summary !== payload?.plan?.goalSummary ? (
        <Text selectable style={[styles.summary, { color: theme.text }]}>{approval.summary}</Text>
      ) : null}
      {context ? <Text selectable style={[styles.summary, { color: theme.textSecondary }]}>{context}</Text> : null}
      {payload?.reason && payload.reason !== approval.summary ? (
        <Text selectable style={[styles.summary, { color: theme.textSecondary }]}>{payload.reason}</Text>
      ) : null}
      {payload?.text ? <Text selectable style={[styles.commandText, { color: theme.text }]}>{payload.text}</Text> : null}
      {payload?.command ? (
        <View style={styles.commandRow}>
          <Terminal size={16} color={theme.textSecondary} strokeWidth={2} />
          <Text selectable style={[styles.commandText, styles.grow, { color: theme.text }]}>{payload.command}</Text>
        </View>
      ) : null}
      {payload?.filePath ? (
        <View style={styles.commandRow}>
          <FileCode size={16} color={theme.textSecondary} strokeWidth={2} />
          <Text selectable style={[styles.commandText, styles.grow, { color: theme.textSecondary }]}>{payload.filePath}</Text>
        </View>
      ) : null}
      {payload?.unifiedDiff ? <DiffView diff={payload.unifiedDiff} /> : null}
      {payload?.plan ? <PlanSteps plan={payload.plan} /> : null}
      {resolved?.feedback ? (
        <Text style={[styles.summary, { color: theme.textSecondary }]}>审阅意见：{resolved.feedback}</Text>
      ) : null}
      {pending && !readOnly ? (
        <View style={styles.actions}>
          <Button label={approval.actionType === "terminal.complete" ? "保留草稿" : "拒绝"} accessibilityLabel={`拒绝：${action}`} variant="secondary" onPress={() => onResolve(false)} disabled={busy} style={styles.grow} />
          <Button label={approval.actionType === "terminal.complete" ? "确认并提交" : "允许"} accessibilityLabel={`允许：${action}`} onPress={() => onResolve(true)} disabled={busy} style={styles.grow} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { paddingVertical: spacing.m, gap: spacing.s },
  grow: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  headerText: { flex: 1, gap: 1 },
  actionTitle: { ...typeScale.body, fontWeight: "600" },
  actionMeta: { ...typeScale.caption, fontWeight: "400" },
  status: { ...typeScale.footnote, fontWeight: "600" },
  summary: { ...typeScale.callout },
  commandRow: { flexDirection: "row", alignItems: "flex-start", gap: spacing.s },
  commandText: { fontFamily: monoFont, fontSize: 13, lineHeight: 19 },
  actions: { flexDirection: "row", gap: spacing.s, marginTop: spacing.xs }
});
