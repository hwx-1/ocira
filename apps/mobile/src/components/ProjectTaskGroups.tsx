import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Folder } from "lucide-react-native";
import { StyleSheet, Text, View } from "react-native";
import { taskRecencyLabel, type TaskProjectGroup } from "@/lib/task-project-groups";
import type { CloudTaskSummary, PendingApproval, TaskSummary } from "@/lib/types";
import { useTheme } from "@/theme/ThemeProvider";
import { monoFont, spacing, typeScale } from "@/theme/tokens";
import { TaskRow } from "./TaskRow";
import { PressableScale } from "./ui";

/** 无框极简目录流（对标 Linear / Codex）：轻透目录头 + 左缩进发丝线任务行，告别盒套盒 */
export function ProjectTaskGroups<T extends TaskSummary | CloudTaskSummary>({ groups, expanded, onToggle, approvals, readOnly, onTask }: {
  groups: ReadonlyArray<TaskProjectGroup<T>>;
  expanded: ReadonlyMap<string, boolean>;
  onToggle: (key: string, next: boolean) => void;
  approvals?: PendingApproval[];
  readOnly?: boolean;
  onTask: (task: T) => void;
}) {
  const { theme } = useTheme();
  const firstKey = groups[0]?.key;
  const [initialKey, setInitialKey] = useState<string>();
  useEffect(() => {
    if (firstKey !== undefined && !groups.some((group) => group.key === initialKey)) setInitialKey(firstKey);
  }, [firstKey, groups, initialKey]);

  return (
    <View style={styles.groups}>
      {groups.map((group) => {
        const open = expanded.get(group.key) ?? group.key === (initialKey ?? firstKey);
        const Chevron = open ? ChevronDown : ChevronRight;
        const deviceName = group.deviceName || (readOnly ? "未知设备" : undefined);
        const titleMeta = [
          deviceName,
          group.path && group.path !== group.title ? group.path : undefined
        ].filter(Boolean).join(" · ");

        return (
          <View key={group.key} style={styles.groupBlock}>
            <PressableScale
              accessibilityLabel={[`项目：${group.title}`, titleMeta, `${group.tasks.length} 条已加载任务`, taskRecencyLabel(group.latest, true)].filter(Boolean).join("，")}
              accessibilityState={{ expanded: open }}
              onPress={() => onToggle(group.key, !open)}
              style={(pressed) => [
                styles.header,
                {
                  borderBottomColor: theme.border,
                  backgroundColor: pressed ? theme.bgSubtle : "transparent"
                }
              ]}
              scaleTo={0.99}
            >
              <Chevron size={14} color={theme.textTertiary} strokeWidth={2.1} />
              <Folder size={14} color={theme.textSecondary} strokeWidth={1.9} />
              <View style={styles.details}>
                <View style={styles.titleRow}>
                  <Text numberOfLines={1} style={[styles.name, { color: theme.text }]}>{group.title}</Text>
                  <Text style={[styles.count, { color: theme.textTertiary }]}>{group.tasks.length}</Text>
                </View>
                {titleMeta ? (
                  <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.pathMeta, { color: theme.textTertiary }]}>
                    {titleMeta}
                  </Text>
                ) : null}
              </View>
              <Text style={[styles.recency, { color: theme.textTertiary }]} numberOfLines={1}>
                {taskRecencyLabel(group.latest)}
              </Text>
            </PressableScale>
            {open ? (
              <View style={styles.tasks}>
                {group.tasks.map((task, idx) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    approvals={approvals}
                    readOnly={readOnly}
                    grouped
                    hideBorder={idx === group.tasks.length - 1}
                    onPress={() => onTask(task)}
                  />
                ))}
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  groups: { gap: spacing.m },
  groupBlock: { gap: 0 },
  header: {
    minHeight: 42,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    paddingVertical: spacing.s,
    paddingHorizontal: 2,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  details: { flex: 1, minWidth: 0, gap: 2 },
  titleRow: { flexDirection: "row", alignItems: "baseline", gap: 6 },
  name: { ...typeScale.footnote, fontWeight: "600", flexShrink: 1 },
  count: { fontFamily: monoFont, fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] },
  pathMeta: { fontFamily: monoFont, fontSize: 11 },
  recency: { ...typeScale.caption, fontWeight: "400", fontVariant: ["tabular-nums"] },
  tasks: { paddingLeft: 2 }
});
