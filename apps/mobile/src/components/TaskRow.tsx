import { StyleSheet, Text, View } from "react-native";
import { basename, formatRelativeTime, taskAttentionLabel, taskStatusLabel, taskStatusTone } from "../lib/format";
import type { CloudTaskSummary, PendingApproval, TaskStatus, TaskSummary } from "../lib/types";
import { useTheme } from "../theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "../theme/tokens";
import { PressableScale, StatusDot, toneColors } from "./ui";

/** 扁平任务会话行（对齐设计稿 06-tasks）：状态圆点 + 标题 + 状态·项目·分支 + 时间 + 运行进度条 */
export function TaskRow({
  task,
  approvals = [],
  onPress,
  hideBorder = false,
  showDevice = false,
  readOnly = false
}: {
  task: TaskSummary | CloudTaskSummary;
  approvals?: PendingApproval[];
  onPress: () => void;
  hideBorder?: boolean;
  /** 云端记录可显示来源设备，避免与当前在线设备混淆。 */
  showDevice?: boolean;
  /** 只读历史不显示实时脉冲与进行中进度动画。 */
  readOnly?: boolean;
}) {
  const { theme } = useTheme();
  // 云端任务只保存字符串状态，取值与本地一致，按同一套文案/色调映射。
  const status = task.status as TaskStatus;
  const active = status === "running" || status === "queued";
  const attention = taskAttentionLabel(task as TaskSummary, approvals);
  const tone = attention ? "amber" : taskStatusTone(status);
  const dotColor = tone === "neutral" ? theme.textTertiary : toneColors(theme, tone).fg;
  const deviceName = "deviceName" in task ? task.deviceName : undefined;

  const metaParts = [
    attention ?? taskStatusLabel(status),
    showDevice ? deviceName ?? "云端" : null,
    readOnly ? "云端只读" : null,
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
        <StatusDot color={dotColor} pulse={active && !readOnly} size={8} />
      </View>
      <View style={styles.main}>
        <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
          {task.title?.trim() || task.prompt}
        </Text>
        <Text style={[styles.sub, { color: theme.textTertiary }]} numberOfLines={1}>
          {metaParts.join(" · ")}
        </Text>
        {active && !readOnly ? (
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
