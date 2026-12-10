import { StyleSheet, Text, View } from "react-native";
import { Folder, GitBranch } from "lucide-react-native";
import { basename, formatRelativeTime, taskStatusLabel, taskStatusTone } from "../lib/format";
import type { TaskSummary } from "../lib/types";
import { useTheme } from "../theme/ThemeProvider";
import { pressScale, radius, shadow, spacing, typeScale } from "../theme/tokens";
import { Pill, PressableScale, StatusDot, toneColors } from "./ui";

export function TaskRow({ task, onPress }: { task: TaskSummary; onPress: () => void }) {
  const { theme } = useTheme();
  const active = task.status === "running" || task.status === "queued";
  const tone = taskStatusTone(task.status);
  const toneColor = toneColors(theme, tone).fg;

  return (
    <PressableScale
      accessibilityLabel={`任务：${task.prompt}`}
      onPress={onPress}
      scaleTo={pressScale.subtle}
      style={(pressed) => [
        styles.container,
        shadow("card", theme),
        {
          backgroundColor: pressed ? theme.bgHover : theme.bg,
          borderColor: theme.border
        }
      ]}
    >
      <View style={styles.header}>
        <View style={[styles.statusChip, { backgroundColor: toneColors(theme, tone).bg }]}>
          <StatusDot color={toneColor} pulse={active} size={6} />
          <Text style={[styles.statusText, { color: toneColor }]}>{taskStatusLabel(task.status)}</Text>
        </View>
        <View style={styles.flex} />
        <Text style={[styles.time, { color: theme.textTertiary }]}>{formatRelativeTime(task.updatedAt)}</Text>
      </View>

      <Text style={[styles.prompt, { color: theme.text }]} numberOfLines={2}>
        {task.prompt}
      </Text>

      <View style={styles.meta}>
        <View style={styles.metaItem}>
          <Folder size={12} color={theme.textTertiary} strokeWidth={2} />
          <Text style={[styles.metaText, { color: theme.textTertiary }]} numberOfLines={1}>
            {basename(task.workspacePath)}
          </Text>
        </View>
        {task.branchName ? (
          <View style={styles.metaItem}>
            <GitBranch size={12} color={theme.textTertiary} strokeWidth={2} />
            <Text style={[styles.metaText, { color: theme.textTertiary }]} numberOfLines={1}>
              {task.branchName}
            </Text>
          </View>
        ) : null}
        {task.modelName ? <Pill label={task.modelName} tone="neutral" /> : null}
      </View>
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: {
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m,
    gap: spacing.s
  },
  header: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  statusChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: radius.pill,
    paddingHorizontal: 9,
    paddingVertical: 4
  },
  statusText: { fontSize: 11, fontWeight: "600" },
  time: { ...typeScale.caption, fontWeight: "400" },
  prompt: { ...typeScale.body, fontWeight: "500" },
  meta: { flexDirection: "row", alignItems: "center", gap: spacing.m, flexWrap: "wrap" },
  metaItem: { flexDirection: "row", alignItems: "center", gap: 4, maxWidth: 160 },
  metaText: { ...typeScale.caption, fontWeight: "400" }
});
