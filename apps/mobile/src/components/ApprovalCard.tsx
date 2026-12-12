import { ScrollView, StyleSheet, Text, View } from "react-native";
import { FileCode, ShieldCheck, Terminal } from "lucide-react-native";
import { actionTypeLabel, formatRelativeTime } from "../lib/format";
import type { PendingApproval } from "../lib/types";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, radius, spacing, typeScale } from "../theme/tokens";
import { DiffView } from "./DiffView";
import { Button, IconTile, Pill } from "./ui";

/** 待审批卡片：摘要 + 命令 / 文件路径 / 补丁预览 + 允许 / 拒绝 */
export function ApprovalCard({
  approval,
  busy,
  readOnly = false,
  onResolve,
  resolved
}: {
  approval: PendingApproval;
  busy?: boolean;
  /** 云端历史或离线记录：只展示，不提供批准/拒绝操作。 */
  readOnly?: boolean;
  onResolve: (approved: boolean, feedback?: string) => void;
  resolved?: { approved: boolean; feedback?: string; auto?: boolean; expired?: boolean } | null;
}) {
  const { theme } = useTheme();
  return (
    <View style={[styles.container, { backgroundColor: theme.bg, borderColor: theme.amberBorder }]}>
      <View style={styles.header}>
        <IconTile icon={ShieldCheck} tone="amber" size={32} />
        <View style={styles.headerText}>
          <Text style={[styles.actionTitle, { color: theme.text }]} numberOfLines={1}>
            {actionTypeLabel(approval.actionType)}
          </Text>
          <Text style={[styles.actionMeta, { color: theme.textTertiary }]}>
            {formatRelativeTime(approval.createdAt) || "刚刚"}
          </Text>
        </View>
        <Pill
          label={resolved ? (resolved.expired ? "已失效" : resolved.approved ? "已允许" : "已拒绝") : readOnly ? "只读" : "待审批"}
          tone={resolved ? (resolved.approved ? "green" : "neutral") : readOnly ? "neutral" : "amber"}
          dot={!resolved && !readOnly}
        />
      </View>

      <Text style={[styles.summary, { color: theme.text }]}>{approval.summary}</Text>

      {approval.payload?.command ? (
        <View style={[styles.block, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
          <Terminal size={13} color={theme.textTertiary} strokeWidth={2} />
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <Text style={[styles.commandText, { color: theme.text }]}>{approval.payload.command}</Text>
          </ScrollView>
        </View>
      ) : null}

      {approval.payload?.filePath ? (
        <View style={styles.fileRow}>
          <FileCode size={13} color={theme.textTertiary} strokeWidth={2} />
          <Text style={[styles.filePath, { color: theme.textSecondary }]} numberOfLines={2}>
            {approval.payload.filePath}
          </Text>
        </View>
      ) : null}

      {approval.payload?.unifiedDiff ? <DiffView diff={approval.payload.unifiedDiff} /> : null}

      {resolved?.feedback ? (
        <Text style={[styles.feedback, { color: theme.textSecondary, backgroundColor: theme.bgSubtle }]}>
          审阅意见：{resolved.feedback}
        </Text>
      ) : null}

      {!resolved && !readOnly ? (
        <View style={styles.actions}>
          <Button label="允许" variant="success" size="md" onPress={() => onResolve(true)} disabled={busy} style={styles.actionButton} />
          <Button label="拒绝" variant="secondary" size="md" onPress={() => onResolve(false)} disabled={busy} style={styles.actionButton} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m,
    gap: spacing.s
  },
  header: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  headerText: { flex: 1, gap: 1 },
  actionTitle: { ...typeScale.callout, fontWeight: "600" },
  actionMeta: { ...typeScale.caption, fontWeight: "400" },
  summary: { ...typeScale.callout, lineHeight: 20 },
  block: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    borderRadius: radius.s,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.s,
    paddingVertical: 8
  },
  commandText: { fontFamily: monoFont, fontSize: 12, lineHeight: 17 },
  fileRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  filePath: { flex: 1, fontSize: 12 },
  actions: { flexDirection: "row", gap: spacing.s, marginTop: spacing.xs },
  actionButton: { flex: 1 },
  feedback: { ...typeScale.footnote, lineHeight: 18, borderRadius: radius.s, padding: spacing.s }
});
