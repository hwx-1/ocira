import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Folder } from "lucide-react-native";
import { StyleSheet, Text, View } from "react-native";
import { taskRecencyLabel, type TaskProjectGroup } from "@/lib/task-project-groups";
import type { CloudTaskSummary, PendingApproval, TaskSummary } from "@/lib/types";
import { useTheme } from "@/theme/ThemeProvider";
import { radius, spacing, typeScale } from "@/theme/tokens";
import { TaskRow } from "./TaskRow";
import { PressableScale } from "./ui";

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
          <View key={group.key}>
            <PressableScale
              accessibilityLabel={[`项目：${group.title}`, titleMeta, `${group.tasks.length} 条已加载任务`, taskRecencyLabel(group.latest, true)].filter(Boolean).join("，")}
              accessibilityState={{ expanded: open }}
              onPress={() => onToggle(group.key, !open)}
              style={(pressed) => [styles.header, { backgroundColor: pressed ? theme.bgHover : theme.bgSubtle }]}
              scaleTo={0.99}
            >
              <Folder size={17} color={theme.textSecondary} strokeWidth={1.8} />
              <View style={styles.details}>
                <View style={styles.titleRow}>
                  <Text numberOfLines={1} style={[styles.name, { color: theme.text }]}>{group.title}</Text>
                  <Text style={[typeScale.caption, { color: theme.textSecondary }]}>{group.tasks.length}</Text>
                </View>
                <Text style={[typeScale.caption, { color: theme.textSecondary }]}>{taskRecencyLabel(group.latest)}</Text>
                {titleMeta ? <Text numberOfLines={1} ellipsizeMode="middle" style={[typeScale.caption, { color: theme.textSecondary }]}>{titleMeta}</Text> : null}
              </View>
              <Chevron size={17} color={theme.textSecondary} strokeWidth={1.8} />
            </PressableScale>
            {open ? (
              <View style={styles.tasks}>
                {group.tasks.map((task) => (
                  <TaskRow key={task.id} task={task} approvals={approvals} readOnly={readOnly} grouped hideBorder onPress={() => onTask(task)} />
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
  groups: { gap: spacing.s },
  header: {
    minHeight: 54, flexDirection: "row", alignItems: "center", gap: spacing.m,
    borderRadius: radius.m, paddingHorizontal: spacing.m, paddingVertical: spacing.s
  },
  details: { flex: 1, minWidth: 0, gap: spacing.xs },
  titleRow: { flexDirection: "row", alignItems: "baseline", gap: spacing.s },
  name: { ...typeScale.callout, fontWeight: "600", flexShrink: 1 },
  tasks: { paddingLeft: spacing.m, paddingRight: spacing.xs }
});
