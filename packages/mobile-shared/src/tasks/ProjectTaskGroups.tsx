import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Folder } from "lucide-react-native";
import { Platform, StyleSheet, Text, View } from "react-native";
import { taskRecencyLabel, type TaskProjectGroup } from "@/tasks/task-project-groups";
import type { CloudTaskSummary, PendingApproval, TaskSummary } from "@/lib/types";
import { useTheme } from "@/theme/ThemeProvider";
import { monoFont, radius, spacing, typeScale } from "@/theme/tokens";
import { TaskRow } from "@/tasks/TaskRow";
import { Appear, PressableScale } from "../components/ui";

const ios = Platform.OS === "ios";

export function ProjectTaskGroups<T extends TaskSummary | CloudTaskSummary>({ groups, expanded, onToggle, searching, approvals, readOnly, onTask }: {
  groups: ReadonlyArray<TaskProjectGroup<T>>;
  expanded: ReadonlyMap<string, boolean>;
  onToggle: (key: string, next: boolean) => void;
  approvals?: PendingApproval[];
  readOnly?: boolean;
  searching?: boolean;
  onTask: (task: T) => void;
}) {
  const { theme } = useTheme();
  const Rows = ios ? Appear : View;
  const firstKey = groups[0]?.key;
  const [initialKey, setInitialKey] = useState<string>();
  useEffect(() => {
    if (firstKey !== undefined && !groups.some((group) => group.key === initialKey)) setInitialKey(firstKey);
  }, [firstKey, groups, initialKey]);

  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const { title } of groups) {
    if (names.has(title)) duplicates.add(title);
    names.add(title);
  }
  return (
    <View style={styles.groups}>
      {groups.map((group) => {
        const open = expanded.get(group.key) ?? (!!searching || group.key === (initialKey ?? firstKey));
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
                  backgroundColor: pressed ? theme.bgHover : ios ? theme.bg : theme.bgSubtle,
                  ...(ios && { borderRadius: 0, paddingVertical: 8, paddingHorizontal: 0, minHeight: 44 })
                }
              ]}
              scaleTo={0.99}
            >
              {!ios && <Folder size={21} color={theme.accent} strokeWidth={1.9} />}
              <View style={styles.details}>
                <View style={styles.titleRow}>
                  <Text numberOfLines={1} style={[styles.name, { color: theme.text }]}>{group.title}</Text>
                  <Text style={[styles.count, { color: theme.textTertiary }]}>{group.tasks.length}</Text>
                </View>
                {titleMeta && (!ios || duplicates.has(group.title)) ? (
                  <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.pathMeta, { color: theme.textTertiary }]}>
                    {titleMeta}
                  </Text>
                ) : null}
              </View>
              {ios && deviceName && !duplicates.has(group.title) && <Text style={[typeScale.caption, { color: theme.textTertiary, maxWidth: "40%" }]} numberOfLines={1}>{deviceName}</Text>}
              {!ios && <Text style={[styles.recency, { color: theme.textTertiary }]} numberOfLines={1}>
                {taskRecencyLabel(group.latest)}
              </Text>}
              <Chevron size={17} color={theme.textSecondary} />
            </PressableScale>
            {open ? (
              <Rows style={ios ? undefined : styles.tasks}>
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
              </Rows>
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
    paddingHorizontal: spacing.m,
    borderRadius: radius.m
  },
  details: { flex: 1, minWidth: 0, gap: 2 },
  titleRow: { flexDirection: "row", alignItems: "baseline", gap: 6 },
  name: { ...(ios ? typeScale.body : typeScale.callout), fontWeight: "600", flexShrink: 1 },
  count: { fontFamily: monoFont, fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] },
  pathMeta: { fontFamily: monoFont, fontSize: 11 },
  recency: { ...typeScale.caption, fontWeight: "400", fontVariant: ["tabular-nums"] },
  tasks: { paddingHorizontal: 6 }
});
