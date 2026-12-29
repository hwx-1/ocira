import { useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { GitBranch, ListChecks, ShieldCheck } from "lucide-react-native";
import type { TimelinePlan } from "./task-timeline";
import type { DagPlan } from "../lib/types";
import { useTheme } from "../theme/ThemeProvider";
import { radius, spacing, typeScale } from "../theme/tokens";
import { Button, Field, Pill, Sheet } from "../components/ui";

type ReviewPlan = DagPlan | TimelinePlan;

/** Shared between the live transcript and the inbox. Older snapshots may omit nodes or dependencies. */
export function PlanSteps({ plan }: { plan: ReviewPlan }) {
  const { theme } = useTheme();
  const nodes = Array.isArray(plan.nodes) ? plan.nodes.filter((node) => node && typeof node.id === "string") : [];
  return (
    <View style={styles.steps}>
      {plan.goalSummary ? <Text selectable style={[styles.goal, { color: theme.text }]}>{plan.goalSummary}</Text> : null}
      {nodes.map((node, index) => {
        const deps = Array.isArray(node.dependsOn) ? node.dependsOn.filter((v) => typeof v === "string") : [];
        const instruction = typeof node.instruction === "string" ? node.instruction.trim() : "";
        return (
          <View key={node.id} style={styles.step}>
            <Text style={[styles.indexText, { color: theme.textSecondary }]}>{index + 1}.</Text>
            <View style={styles.stepBody}>
              <Text style={[styles.stepTitle, { color: theme.text }]}>
                {node.title || node.id}{node.isVerificationStep === true ? " · 验证" : ""}
              </Text>
              {instruction && instruction !== node.title ? (
                <Text selectable style={[styles.detail, { color: theme.textSecondary }]}>{instruction}</Text>
              ) : null}
              {node.expertId ? <Text style={[styles.meta, { color: theme.textSecondary }]}>{node.expertId}</Text> : null}
              {deps.length > 0 ? (
                <View style={styles.dependency}>
                  <GitBranch size={13} color={theme.textSecondary} />
                  <Text style={[styles.meta, styles.flex, { color: theme.textSecondary }]}>依赖：{deps.join("、")}</Text>
                </View>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

export function PlanReviewCard({
  plan, round, status, feedback, busy, readOnly, onResolve
}: {
  plan: ReviewPlan;
  round?: number;
  status?: "pending" | "approved" | "rejected" | "expired";
  feedback?: string;
  busy?: boolean;
  readOnly?: boolean;
  onResolve: (approved: boolean, feedback?: string) => void;
}) {
  const { theme } = useTheme();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const pending = status === "pending";
  const actionable = pending && !readOnly;
  const label = pending ? (readOnly ? "待审批 · 只读" : "待审批") : status === "approved" ? "已允许" : status === "expired" ? "已失效" : status === "rejected" ? "已驳回" : "仅展示";
  const tone = pending ? "amber" : status === "approved" ? "green" : status === "rejected" ? "red" : "neutral";
  const tint = pending ? theme.amber : status === "approved" ? theme.green : status === "rejected" ? theme.red : theme.textSecondary;
  return (
    <View style={[styles.container, { backgroundColor: theme.bgSubtle, borderColor: pending ? theme.amberBorder : theme.border }, theme.monochrome && { borderWidth: 0, backgroundColor: "transparent", paddingHorizontal: 0 }]}>
      {!theme.monochrome && <View style={[styles.rail, { backgroundColor: tint }]} />}
      <View style={styles.header}>
        <ShieldCheck size={17} color={tint} strokeWidth={2} />
        <Text style={[styles.title, { color: theme.text }]}>执行计划{round ? ` · 第 ${round} 轮` : ""}</Text>
        <Pill label={label} tone={tone} />
      </View>
      <PlanSteps plan={plan} />
      {feedback ? <Text style={[styles.detail, { color: theme.textSecondary }]}>审阅意见：{feedback}</Text> : null}
      {actionable ? (
        <>
          <View style={styles.actions}>
            <Button label="驳回" variant="secondary" disabled={busy} onPress={() => setRejecting(true)} style={styles.flex} />
            <Button label="允许并执行" icon={ListChecks} disabled={busy} onPress={() => onResolve(true)} style={styles.flex} />
          </View>
          <Sheet art="edit" visible={rejecting} title="驳回计划" onClose={() => setRejecting(false)} dismissible={!busy}>
            <ScrollView contentContainerStyle={styles.rejectBody} keyboardShouldPersistTaps="handled">
              <Text style={[styles.detail, { color: theme.textSecondary }]}>{plan.goalSummary}</Text>
              <Field accessibilityLabel="调整意见，必填" value={reason} onChangeText={setReason}
                placeholder="说明计划需要如何调整（必填）" multiline maxLength={2000} autoFocus editable={!busy} />
              <Button label="确认驳回" variant="danger" disabled={!reason.trim() || busy}
                onPress={() => { setRejecting(false); onResolve(false, reason.trim()); }} />
            </ScrollView>
          </Sheet>
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: spacing.m,
    paddingLeft: spacing.m + 4,
    paddingRight: spacing.m,
    paddingVertical: spacing.m,
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden"
  },
  rail: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 3
  },
  flex: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  title: { ...typeScale.body, flex: 1, fontWeight: "600" },
  goal: { ...typeScale.body },
  steps: { gap: spacing.m },
  step: { flexDirection: "row", alignItems: "flex-start", gap: spacing.s },
  stepBody: { flex: 1, gap: spacing.xs },
  indexText: { ...typeScale.callout, fontVariant: ["tabular-nums"] },
  stepTitle: { ...typeScale.callout, fontWeight: "600" },
  detail: { ...typeScale.footnote },
  meta: { ...typeScale.caption, fontWeight: "400" },
  dependency: { flexDirection: "row", alignItems: "center", gap: 4 },
  actions: { flexDirection: "row", gap: spacing.s },
  rejectBody: { gap: spacing.l, padding: spacing.l }
});
