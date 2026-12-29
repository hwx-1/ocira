import { StyleSheet, Text, View } from "react-native";
import { CheckCircle2, CircleDashed, CircleMinus, CircleX, Clock3, MessageCircleQuestion } from "lucide-react-native";
import { basename, formatRelativeTime, taskAttentionLabel, taskStatusLabel } from "@/lib/format";
import { taskRecency, taskRecencyLabel } from "@/tasks/task-project-groups";
import type { TaskStatus, TaskSummary } from "@/lib/types";
import { useTheme } from "@/theme/ThemeProvider";
import { typeScale } from "@/theme/tokens";
import { PressableScale } from "@/components/ui";
import type { TaskRowProps } from "@shared/src/tasks/TaskRow";

export function TaskRow({ task, approvals = [], onPress, hideBorder, grouped, readOnly, spotlight }: TaskRowProps) {
  const { theme } = useTheme();
  const status = task.status as TaskStatus;
  const attention = !readOnly ? taskAttentionLabel(task as TaskSummary, approvals) : null;
  const label = attention || taskStatusLabel(status);
  const Icon = attention || status === "waiting_input" ? MessageCircleQuestion :
    status === "completed" ? CheckCircle2 : status === "failed" ? CircleX : status === "queued" ? Clock3 :
    status === "running" ? CircleDashed : CircleMinus;
  const title = task.title?.trim() || task.prompt;
  const recency = taskRecency(task);
  const color = attention || spotlight ? theme.text : status === "failed" ? theme.red : theme.textTertiary;
  return <PressableScale onPress={onPress} accessibilityLabel={[
      "任务：" + title, label, readOnly && "云端只读", task.workspacePath, task.branchName, taskRecencyLabel(recency, true)
    ].filter(Boolean).join("，")} scaleTo={.99}
    style={pressed => [styles.row, { backgroundColor: pressed ? theme.bgHover : theme.bg }]}>
    <View style={styles.icon}><Icon size={19} strokeWidth={1.8} color={color} /></View>
    <View style={[styles.copy, { borderBottomColor: theme.border, borderBottomWidth: hideBorder ? 0 : StyleSheet.hairlineWidth }]}>
      <Text numberOfLines={2} style={[styles.title, { color: theme.text }]}>{title}</Text>
      <View style={styles.meta}>
        <Text style={[typeScale.footnote, { color }]}>{label}</Text>
        {!grouped && <Text numberOfLines={1} style={[typeScale.footnote, { flexShrink: 1, color: theme.textTertiary }]}>{basename(task.workspacePath)}</Text>}
        <Text style={[styles.time, { color: theme.textTertiary }]}>{recency.at ? formatRelativeTime(recency.at) : "暂无时间"}</Text>
      </View>
    </View>
  </PressableScale>;
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", gap: 12, alignItems: "flex-start" },
  icon: { paddingTop: 17 },
  copy: { flex: 1, gap: 5, paddingVertical: 14 },
  title: { ...typeScale.body, fontWeight: "500" },
  meta: { flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap" },
  time: { ...typeScale.footnote, marginLeft: "auto", fontVariant: ["tabular-nums"] }
});
