import { StyleSheet, Text, View } from "react-native";
import { basename, formatRelativeTime, taskAttentionLabel, taskStatusLabel, taskStatusTone } from "../lib/format";
import type { PendingApproval, TaskSummary } from "../lib/types";
import { useTheme } from "../theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "../theme/tokens";
import { PressableScale, StatusDot, toneColors } from "./ui";

/** 扁平任务会话行（对齐设计稿 06-tasks）：状态圆点 + 标题 + 状态·项目·分支 + 时间 + 运行进度条 */
export function TaskRow({
  task,
  approvals = [],
  onPress,
  hideBorder = false
}: {
  task: TaskSummary;
  approvals?: PendingApproval[];
  onPress: () => void;
  hideBorder?: boolean;
}) {
  const { theme } = useTheme();
  const active = task.status === "running" || task.status === "queued";
  const attention = taskAttentionLabel(task, approvals);
  const tone = attention ? "amber" : taskStatusTone(task.status);
  const dotColor = tone === "neutral" ? theme.textTertiary : toneColors(theme, tone).fg;

  const metaParts = [
    attention ?? taskStatusLabel(task.status),
    basename(task.workspacePath),
    task.branchName
  ].filter(Boolean);

  return (
    <PressableScale
      accessibilityLabel={`任务：${task.title || task.prompt}`}
      onPress={onPress}
      scaleTo={pressScale.subtle}
      style={(pressed) => [
        styles.row,
        !hideBorder && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border },
        pressed ? { backgroundColor: theme.bgSubtle } : null
      ]}
    >
      <View style={styles.dotWrap}>
        <StatusDot color={dotColor} pulse={active} size={8} />
      </View>
      <View style={styles.main}>
        <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
          {task.title?.trim() || task.prompt}
        </Text>
        <Text style={[styles.sub, { color: theme.textTertiary }]} numberOfLines={1}>
          {metaParts.join(" · ")}
        </Text>
        {active ? (
          <View style={[styles.progressTrack, { backgroundColor: theme.bgSubtle }]}>
            <View style={[styles.progressFill, { backgroundColor: theme.accent }]} />
          </View>
        ) : null}
      </View>
      <Text style={[styles.time, { color: theme.textTertiary }]}>
        {formatRelativeTime(task.updatedAt)}
      </Text>
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    paddingVertical: 14,
    paddingHorizontal: 2
  },
  dotWrap: {
    width: 14,
    alignItems: "center",
    justifyContent: "center"
  },
  main: {
    flex: 1,
    minWidth: 0,
    gap: 4
  },
  title: {
    ...typeScale.body,
    fontWeight: "500"
  },
  sub: {
    ...typeScale.footnote
  },
  progressTrack: {
    height: 3,
    borderRadius: radius.pill,
    overflow: "hidden",
    marginTop: 4
  },
  progressFill: {
    width: "62%",
    height: "100%",
    borderRadius: radius.pill
  },
  time: {
    ...typeScale.caption,
    fontWeight: "400"
  }
});
