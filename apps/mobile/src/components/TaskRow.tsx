import { StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { basename, taskAttentionLabel, taskStatusLabel, taskStatusTone } from "../lib/format";
import { taskRecency, taskRecencyLabel } from "../lib/task-project-groups";
import type { CloudTaskSummary, PendingApproval, TaskStatus, TaskSummary } from "../lib/types";
import { useTheme } from "../theme/ThemeProvider";
import { pressScale, spacing, typeScale } from "../theme/tokens";
import { PressableScale, StatusDot, toneColors } from "./ui";

/** 扁平任务会话行（对齐设计稿 06-tasks）：状态圆点 + 标题 + 状态·项目·分支 + 时间 */
export function TaskRow({
  task,
  approvals = [],
  onPress,
  hideBorder = false,
  showDevice = false,
  readOnly = false,
  grouped = false
}: {
  task: TaskSummary | CloudTaskSummary;
  approvals?: PendingApproval[];
  onPress: () => void;
  hideBorder?: boolean;
  /** 云端记录可显示来源设备，避免与当前在线设备混淆。 */
  showDevice?: boolean;
  /** 只读历史不显示实时脉冲。 */
  readOnly?: boolean;
  grouped?: boolean;
}) {
  const { theme } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const stackTime = width / Math.max(1, fontScale) < 375;
  // 云端任务只保存字符串状态，取值与本地一致，按同一套文案/色调映射。
  const status = task.status as TaskStatus;
  const active = status === "running" || status === "queued";
  const attention = taskAttentionLabel(task as TaskSummary, approvals);
  const tone = attention ? "amber" : taskStatusTone(status);
  const dotColor = tone === "neutral" ? theme.textTertiary : toneColors(theme, tone).fg;
  const deviceName = "deviceName" in task ? task.deviceName : undefined;

  const recency = taskRecency(task);
  const metaParts = [
    attention ?? taskStatusLabel(status),
    showDevice ? deviceName ?? "云端" : null,
    readOnly ? "云端只读" : null,
    grouped ? null : basename(task.workspacePath),
    task.branchName
  ].filter(Boolean);

  return (
    <PressableScale
      accessibilityLabel={`任务：${task.title?.trim() || task.prompt}，${metaParts.join("，")}，${taskRecencyLabel(recency, true)}`}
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
        <Text style={[styles.sub, { color: theme.textSecondary }]} numberOfLines={stackTime ? 2 : 1}>
          {metaParts.join(" · ")}
        </Text>
        {stackTime ? <Text style={[typeScale.caption, { color: theme.textSecondary }]}>{taskRecencyLabel(recency)}</Text> : null}
      </View>
      {!stackTime ? <Text style={[styles.time, { color: theme.textSecondary }]}>{taskRecencyLabel(recency)}</Text> : null}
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
  time: {
    ...typeScale.caption,
    fontWeight: "400",
    maxWidth: "42%",
    textAlign: "right"
  }
});
