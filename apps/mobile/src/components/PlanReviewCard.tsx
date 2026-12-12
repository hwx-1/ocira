import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { GitBranch, ListChecks, ShieldCheck } from "lucide-react-native";
import type { DagPlan } from "../lib/types";
import { useTheme } from "../theme/ThemeProvider";
import { radius, spacing, typeScale } from "../theme/tokens";
import { Button, Card, Field, Pill } from "./ui";

export function PlanReviewCard({
  plan,
  round,
  status,
  feedback,
  busy,
  readOnly = false,
  onResolve
}: {
  plan: DagPlan;
  round?: number;
  status?: "pending" | "approved" | "rejected" | "expired";
  feedback?: string;
  busy?: boolean;
  /** 云端历史只读；不显示允许/驳回按钮。 */
  readOnly?: boolean;
  onResolve: (approved: boolean, feedback?: string) => void;
}) {
  const { theme } = useTheme();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const pending = status === "pending";

  return (
    <Card style={{ borderColor: pending ? theme.amberBorder : theme.border, backgroundColor: pending ? theme.amberBg : undefined }}>
      <View style={styles.header}>
        <ShieldCheck size={17} color={pending ? theme.amber : theme.green} strokeWidth={2} />
        <Text style={[styles.title, { color: theme.text }]}>执行计划{round ? ` · 第 ${round} 轮` : ""}</Text>
        <View style={styles.flex} />
        <Pill
          label={pending ? (readOnly ? "只读" : "待批准") : status === "approved" ? "已允许" : status === "expired" ? "已失效" : status === "rejected" ? "已驳回" : "仅展示"}
          tone={pending && !readOnly ? "amber" : status === "approved" ? "green" : "neutral"}
          dot={pending && !readOnly}
        />
      </View>
      <Text style={[styles.goal, { color: theme.text }]}>{plan.goalSummary}</Text>
      <View style={styles.steps}>
        {plan.nodes.map((node, index) => (
          <View key={node.id} style={[styles.step, { borderColor: theme.border, backgroundColor: theme.bg }]}>
            <View style={styles.stepHead}>
              <View style={[styles.index, { backgroundColor: theme.accentSoft }]}>
                <Text style={[styles.indexText, { color: theme.text }]}>{index + 1}</Text>
              </View>
              <Text style={[styles.stepTitle, { color: theme.text }]} numberOfLines={2}>{node.title}</Text>
              {node.isVerificationStep ? <Pill label="验证" tone="blue" /> : null}
            </View>
            <Text style={[styles.meta, { color: theme.textTertiary }]}>专家：{node.expertId}</Text>
            {node.dependsOn.length > 0 ? (
              <View style={styles.dependency}>
                <GitBranch size={11} color={theme.textTertiary} />
                <Text style={[styles.meta, { color: theme.textTertiary }]} numberOfLines={2}>
                  依赖：{node.dependsOn.join("、")}
                </Text>
              </View>
            ) : null}
          </View>
        ))}
      </View>
      {feedback ? (
        <Text style={[styles.feedback, { color: theme.textSecondary, backgroundColor: theme.bg }]}>审阅意见：{feedback}</Text>
      ) : null}
      {pending && !rejecting && !readOnly ? (
        <View style={styles.actions}>
          <Button label="允许并执行" variant="success" icon={ListChecks} disabled={busy} onPress={() => onResolve(true)} style={styles.flex} />
          <Button label="驳回" variant="secondary" disabled={busy} onPress={() => setRejecting(true)} style={styles.flex} />
        </View>
      ) : null}
      {pending && rejecting && !readOnly ? (
        <View style={styles.rejectBox}>
          <Field
            value={reason}
            onChangeText={setReason}
            placeholder="说明计划需要如何调整（必填）"
            multiline
            maxLength={2000}
            autoFocus
          />
          <View style={styles.actions}>
            <Button label="返回" variant="ghost" onPress={() => setRejecting(false)} style={styles.flex} />
            <Button
              label="确认驳回"
              variant="danger"
              disabled={!reason.trim() || busy}
              onPress={() => onResolve(false, reason)}
              style={styles.flex}
            />
          </View>
        </View>
      ) : null}
    </Card>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  title: { ...typeScale.callout, fontWeight: "700" },
  goal: { ...typeScale.footnote, lineHeight: 20 },
  steps: { gap: spacing.s },
  step: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.m, padding: spacing.m, gap: 5 },
  stepHead: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  index: { width: 22, height: 22, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" },
  indexText: { fontSize: 11, fontWeight: "700" },
  stepTitle: { ...typeScale.footnote, fontWeight: "600", flex: 1 },
  meta: { ...typeScale.caption, fontWeight: "400" },
  dependency: { flexDirection: "row", alignItems: "center", gap: 4 },
  actions: { flexDirection: "row", gap: spacing.s },
  rejectBox: { gap: spacing.s },
  feedback: { ...typeScale.footnote, lineHeight: 18, borderRadius: radius.s, padding: spacing.s }
});
