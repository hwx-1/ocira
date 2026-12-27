import { StyleSheet, Text, View } from "react-native";
import { Check, CircleDashed, Clock3, GitBranch, MessageCircleQuestion, Minus, X } from "lucide-react-native";
import { basename, taskAttentionLabel, taskStatusLabel, taskStatusTone } from "@/lib/format";
import { taskRecency, taskRecencyLabel } from "@/tasks/task-project-groups";
import type { TaskStatus, TaskSummary } from "@/lib/types";
import { useTheme } from "@/theme/ThemeProvider";
import { typeScale } from "@/theme/tokens";
import { PressableScale, StatusDot, toneColors } from "@/components/ui";
import type { TaskRowProps } from "@shared/src/tasks/TaskRow";

export function TaskRow({ task, approvals = [], onPress, hideBorder, showDevice, grouped, readOnly, spotlight }: TaskRowProps) {
  const { theme } = useTheme();
  const status = task.status as TaskStatus;
  const attention = !readOnly ? taskAttentionLabel(task as TaskSummary, approvals) : null;
  const label = attention || taskStatusLabel(status);
  const { fg, bg } = toneColors(theme, attention ? "amber" : taskStatusTone(status));
  const Icon = attention || status === "waiting_input" ? MessageCircleQuestion :
    status === "completed" ? Check : status === "failed" ? X : status === "queued" ? Clock3 :
    status === "running" ? CircleDashed : Minus;
  const title = task.title?.trim() || task.prompt;
  const device = showDevice && "deviceName" in task ? task.deviceName || "云端" : "";
  const workspace = grouped ? "" : basename(task.workspacePath);
  const recency = taskRecency(task);
  const info = [device, workspace, task.branchName].filter(Boolean).join(" · ");
  return <PressableScale onPress={onPress} accessibilityLabel={[
      (spotlight ? "活跃任务：" : "任务：") + title, label, readOnly && "云端只读", info, taskRecencyLabel(recency, true)
    ].filter(Boolean).join("，")}
    style={pressed => [styles.row, spotlight && styles.focus, {
      backgroundColor: pressed ? theme.bgHover : theme.bgElevated, borderBottomColor: theme.border,
      borderBottomWidth: spotlight || hideBorder ? 0 : StyleSheet.hairlineWidth
    }]}>
    <View style={[styles.status, { backgroundColor: bg }]}>
      <Icon size={17} strokeWidth={2.4} color={fg} />
    </View>
    <View style={styles.copy}>
      <Text numberOfLines={2} style={[styles.title, { color: theme.text }]}>{title}</Text>
      <View style={styles.meta}>
        {!readOnly && status === "running" && <StatusDot color={fg} pulse size={6} />}
        <Text style={[styles.label, { color: fg }]}>{label}</Text>
        {readOnly && <Text style={[typeScale.caption, { color: theme.textTertiary }]}>只读</Text>}
        <Text numberOfLines={1} style={[styles.time, { color: theme.textTertiary }]}>{taskRecencyLabel(recency)}</Text>
      </View>
      {!!info && <View style={styles.meta}>
        {task.branchName && <GitBranch size={12} color={theme.textTertiary} />}
        <Text ellipsizeMode="middle" numberOfLines={1} style={[styles.detail, { color: theme.textSecondary }]}>{info}</Text>
      </View>}
    </View>
  </PressableScale>;
}
const styles = StyleSheet.create({
  row: { flexDirection: "row", gap: 11, paddingVertical: 14 },
  focus: { borderRadius: 20, borderCurve: "continuous", paddingHorizontal: 15 },
  status: { width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: 14 },
  copy: { flex: 1, gap: 5 },
  title: { ...typeScale.body, fontWeight: "600", lineHeight: 22 },
  meta: { flexDirection: "row", alignItems: "center", gap: 7, flexWrap: "wrap" },
  label: { ...typeScale.footnote, fontWeight: "500" },
  time: { ...typeScale.caption, fontWeight: "400", marginLeft: "auto", fontVariant: ["tabular-nums"] },
  detail: { ...typeScale.footnote, flexShrink: 1 }
});
