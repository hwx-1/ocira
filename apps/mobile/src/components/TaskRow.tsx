import { StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { Folder, GitBranch } from "lucide-react-native";
import { basename, taskAttentionLabel, taskStatusLabel, taskStatusTone } from "../lib/format";
import { taskRecency, taskRecencyLabel } from "../lib/task-project-groups";
import type { CloudTaskSummary, PendingApproval, TaskStatus, TaskSummary } from "../lib/types";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, pressScale, radius, spacing, typeScale } from "../theme/tokens";
import { PressableScale, StatusDot, toneColors } from "./ui";

/**
 * Codex 任务行：
 * - 默认态：高呼吸感无框行 + 左缩进 22pt 极细发丝分隔线
 * - spotlight 态：活跃中焦点卡（圆角 16pt bgSubtle + 仓库/分支等宽元信息）
 */
export function TaskRow({
  task,
  approvals = [],
  onPress,
  hideBorder = false,
  showDevice = false,
  readOnly = false,
  grouped = false,
  spotlight = false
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
  spotlight?: boolean;
}) {
  const { theme } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const stackTime = width / Math.max(1, fontScale) < 375;
  const status = task.status as TaskStatus;
  const active = status === "running" || status === "queued";
  const attention = taskAttentionLabel(task as TaskSummary, approvals);
  const tone = attention ? "amber" : taskStatusTone(status);
  const dotColor = tone === "neutral" ? theme.textTertiary : toneColors(theme, tone).fg;
  const deviceName = "deviceName" in task ? task.deviceName : undefined;

  const recency = taskRecency(task);
  const statusText = attention ?? taskStatusLabel(status);
  const workspaceName = basename(task.workspacePath);
  const a11yMeta = [
    statusText,
    showDevice ? deviceName ?? "云端" : null,
    readOnly ? "云端只读" : null,
    grouped ? null : workspaceName,
    task.branchName
  ].filter(Boolean);

  if (spotlight) {
    return (
      <PressableScale
        accessibilityLabel={`活跃任务：${task.title?.trim() || task.prompt}，${a11yMeta.join("，")}，${taskRecencyLabel(recency, true)}`}
        onPress={onPress}
        scaleTo={pressScale.subtle}
        style={(pressed) => [
          styles.spotlightCard,
          {
            backgroundColor: pressed ? theme.bgHover : theme.bgSubtle,
            borderColor: attention ? theme.amberBorder : theme.border
          }
        ]}
      >
        <View style={styles.spotlightTop}>
          <StatusDot color={dotColor} pulse={active && !readOnly} size={8} />
          <Text style={[styles.spotlightTitle, { color: theme.text }]} numberOfLines={1}>
            {task.title?.trim() || task.prompt}
          </Text>
          <Text style={[styles.time, { color: theme.textTertiary }]} numberOfLines={1}>
            {taskRecencyLabel(recency)}
          </Text>
        </View>
        <View style={styles.spotlightStatusRow}>
          <Text
            style={[
              styles.spotlightStatus,
              { color: attention ? theme.amber : active ? theme.thinkingAccent : theme.textSecondary }
            ]}
            numberOfLines={1}
          >
            {statusText}
            {(task.round ?? 0) > 0 ? ` · 第 ${task.round} 轮` : ""}
          </Text>
        </View>
        <View style={styles.spotlightMetaRow}>
          {workspaceName ? (
            <View style={styles.metaChip}>
              <Folder size={11} color={theme.textTertiary} strokeWidth={1.9} />
              <Text style={[styles.monoMeta, { color: theme.textTertiary }]} numberOfLines={1}>
                {workspaceName}
              </Text>
            </View>
          ) : null}
          {task.branchName ? (
            <View style={styles.metaChip}>
              <GitBranch size={11} color={theme.textTertiary} strokeWidth={1.9} />
              <Text style={[styles.monoMeta, { color: theme.textTertiary }]} numberOfLines={1}>
                {task.branchName}
              </Text>
            </View>
          ) : null}
        </View>
      </PressableScale>
    );
  }

  return (
    <PressableScale
      accessibilityLabel={`任务：${task.title?.trim() || task.prompt}，${a11yMeta.join("，")}，${taskRecencyLabel(recency, true)}`}
      onPress={onPress}
      scaleTo={pressScale.subtle}
      style={(pressed) => [styles.row, pressed ? { backgroundColor: theme.bgSubtle } : null]}
    >
      <View style={styles.dotWrap}>
        <StatusDot color={dotColor} pulse={active && !readOnly} size={8} />
      </View>
      <View
        style={[
          styles.mainWrap,
          !hideBorder && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border }
        ]}
      >
        <View style={styles.titleLine}>
          <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
            {task.title?.trim() || task.prompt}
          </Text>
          {!stackTime ? (
            <Text style={[styles.time, { color: theme.textTertiary }]} numberOfLines={1}>
              {taskRecencyLabel(recency)}
            </Text>
          ) : null}
        </View>
        <View style={styles.subLine}>
          <Text
            style={[
              styles.statusInline,
              { color: attention ? theme.amber : tone === "red" ? theme.red : theme.textSecondary }
            ]}
            numberOfLines={1}
          >
            {statusText}
          </Text>
          {showDevice ? (
            <Text style={[styles.subText, { color: theme.textTertiary }]} numberOfLines={1}>
              · {deviceName ?? "云端"}
            </Text>
          ) : null}
          {readOnly ? (
            <View style={[styles.readonlyBadge, { backgroundColor: theme.bgSubtle }]}>
              <Text style={[styles.readonlyText, { color: theme.textTertiary }]}>只读</Text>
            </View>
          ) : null}
          {!grouped && workspaceName ? (
            <Text style={[styles.monoMeta, { color: theme.textTertiary }]} numberOfLines={1}>
              · {workspaceName}
            </Text>
          ) : null}
          {task.branchName ? (
            <Text style={[styles.monoMeta, styles.branchFlex, { color: theme.textTertiary }]} numberOfLines={1}>
              · {task.branchName}
            </Text>
          ) : null}
        </View>
        {stackTime ? (
          <Text style={[styles.timeStacked, { color: theme.textTertiary }]}>{taskRecencyLabel(recency)}</Text>
        ) : null}
      </View>
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.m,
    paddingHorizontal: 2
  },
  dotWrap: {
    width: 14,
    paddingTop: 18,
    alignItems: "center",
    justifyContent: "center"
  },
  mainWrap: {
    flex: 1,
    minWidth: 0,
    paddingVertical: 13,
    gap: 4
  },
  titleLine: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: spacing.s
  },
  title: {
    ...typeScale.body,
    fontWeight: "500",
    flex: 1
  },
  subLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexWrap: "nowrap"
  },
  statusInline: {
    ...typeScale.caption,
    fontWeight: "600"
  },
  subText: {
    ...typeScale.caption,
    fontWeight: "400",
    flexShrink: 1
  },
  readonlyBadge: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4
  },
  readonlyText: {
    fontSize: 10,
    fontWeight: "600"
  },
  monoMeta: {
    fontFamily: monoFont,
    fontSize: 11.5,
    flexShrink: 1
  },
  branchFlex: {
    flexShrink: 2
  },
  time: {
    ...typeScale.caption,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
    textAlign: "right"
  },
  timeStacked: {
    ...typeScale.caption,
    fontWeight: "400",
    fontVariant: ["tabular-nums"]
  },
  spotlightCard: {
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m + 2,
    paddingVertical: spacing.m,
    gap: 6
  },
  spotlightTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s
  },
  spotlightTitle: {
    ...typeScale.body,
    fontWeight: "600",
    flex: 1
  },
  spotlightStatusRow: {
    paddingLeft: 16
  },
  spotlightStatus: {
    ...typeScale.footnote,
    fontWeight: "500"
  },
  spotlightMetaRow: {
    paddingLeft: 16,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    flexWrap: "wrap"
  },
  metaChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    maxWidth: "48%"
  }
});
