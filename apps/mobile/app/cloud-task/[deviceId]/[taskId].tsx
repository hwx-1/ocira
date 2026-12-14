import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { Cloud, ListChecks, LockKeyhole } from "lucide-react-native";
import { TopBar } from "@/components/ChatChrome";
import { TaskConversation } from "@/components/TaskConversation";
import { Banner, Button, EmptyState, Pill, Screen, StatusDot, toneColors } from "@/components/ui";
import { basename, describeEvent, formatRelativeTime, isTaskActive, taskStatusLabel, taskStatusTone } from "@/lib/format";
import { applyTaskEvents, createEmptyTimeline, type TaskTimelineState } from "@/lib/task-timeline";
import type {
  CloudTaskApprovalView,
  CloudTaskDetail,
  CloudTaskEventView,
  DaemonEvent,
  PendingApproval,
  TaskStatus
} from "@/lib/types";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { radius, spacing, typeScale } from "@/theme/tokens";

const PAGE_SIZE = 200;

function stringifyEvent(event: DaemonEvent): string {
  try {
    const text = JSON.stringify(event);
    return text.length > 600 ? `${text.slice(0, 600)}…` : text;
  } catch {
    return "事件内容无法显示";
  }
}

function toPendingApproval(approval: CloudTaskApprovalView, taskId: string): PendingApproval {
  const payload = approval.payload as PendingApproval["payload"];
  return {
    approvalId: approval.id,
    taskId,
    actionType: approval.actionType,
    summary: approval.summary,
    payload,
    status: approval.status === "approved" || approval.status === "rejected" || approval.status === "expired"
      ? approval.status
      : "pending",
    createdAt: approval.createdAt
  };
}

function approvalStatusLabel(status: string | undefined): string {
  switch (status) {
    case "approved":
      return "已允许";
    case "rejected":
      return "已拒绝";
    case "expired":
      return "已失效";
    case "pending":
      return "待处理";
    default:
      return "未知";
  }
}

export default function CloudTaskDetailScreen() {
  const router = useRouter();
  const { theme } = useTheme();
  const { api } = useSession();
  const params = useLocalSearchParams<{ deviceId?: string | string[]; taskId?: string | string[] }>();
  const deviceId = Array.isArray(params.deviceId) ? params.deviceId[0] ?? "" : params.deviceId ?? "";
  const taskId = Array.isArray(params.taskId) ? params.taskId[0] ?? "" : params.taskId ?? "";

  const [detail, setDetail] = useState<CloudTaskDetail | null>(null);
  const [timeline, setTimeline] = useState<TaskTimelineState>(() => createEmptyTimeline(true));
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [beforeSeq, setBeforeSeq] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showRawEvents, setShowRawEvents] = useState(false);
  const [showMissingApprovals, setShowMissingApprovals] = useState(false);
  const recordsRef = useRef<Map<number, DaemonEvent>>(new Map());
  const generationRef = useRef(0);

  const rebuild = useCallback(() => {
    const events = [...recordsRef.current.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([seq, event]) => ({ ...event, seq }));
    setTimeline(applyTaskEvents(createEmptyTimeline(true), events));
  }, []);

  const mergeEvents = useCallback(
    (events: CloudTaskEventView[]) => {
      for (const record of events) {
        if (!recordsRef.current.has(record.seq)) {
          recordsRef.current.set(record.seq, { ...(record.event as DaemonEvent), seq: record.seq });
        }
      }
      rebuild();
    },
    [rebuild]
  );

  const loadInitial = useCallback(async () => {
    if (!deviceId || !taskId) {
      setLoading(false);
      setError("任务链接缺少设备或任务 id。");
      return;
    }
    const generation = ++generationRef.current;
    recordsRef.current.clear();
    setShowRawEvents(false);
    setShowMissingApprovals(false);
    setLoading(true);
    setError(null);
    try {
      const [nextDetail, eventPage] = await Promise.all([
        api.fetchCloudTask(deviceId, taskId),
        api.fetchCloudTaskEvents(deviceId, taskId, { limit: PAGE_SIZE })
      ]);
      if (generationRef.current !== generation) return;
      setDetail(nextDetail);
      mergeEvents(eventPage.events);
      setHasMore(eventPage.hasMore);
      setBeforeSeq(eventPage.nextBeforeSeq);
    } catch (err) {
      if (generationRef.current === generation) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (generationRef.current === generation) setLoading(false);
    }
  }, [api, deviceId, mergeEvents, taskId]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  const loadOlder = async () => {
    if (!beforeSeq || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await api.fetchCloudTaskEvents(deviceId, taskId, {
        limit: PAGE_SIZE,
        beforeSeq
      });
      mergeEvents(page.events);
      setHasMore(page.hasMore);
      setBeforeSeq(page.nextBeforeSeq);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOlder(false);
    }
  };

  const approvals = useMemo(
    () => (detail?.approvals ?? []).map((item) => toPendingApproval(item, taskId)),
    [detail?.approvals, taskId]
  );
  const missingApprovals = useMemo(() => {
    const displayed = new Set(
      timeline.items.flatMap((item) =>
        (item.kind === "plan" || item.kind === "approval") && item.approvalId
          ? [item.approvalId]
          : []
      )
    );
    return approvals.filter((approval) => !displayed.has(approval.approvalId));
  }, [approvals, timeline.items]);
  const rawEvents = useMemo(
    () =>
      [...recordsRef.current.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([seq, event]) => ({ seq, event })),
    // timeline 更新会触发渲染；此处读取同一批已归并的原始记录。
    [timeline]
  );
  const task = detail?.task;
  const title = task?.title?.trim() || task?.prompt || "云端任务";
  // 云端只存字符串状态；与本地 TaskStatus 同名取值，直接按同一套文案映射。
  const status = (task?.status ?? "") as TaskStatus;
  const tone = task ? taskStatusTone(status) : "neutral";
  const dotColor = tone === "neutral" ? theme.textTertiary : toneColors(theme, tone).fg;

  return (
    <Screen>
      <TopBar title="云端任务详情" onBack={() => router.back()} />
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <Banner
          text="这是桌面端同步的只读云端记录，不代表设备当前在线；追问、审批、停止和文件控制请在设备在线时操作。"
          tone="blue"
        />
        {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}

        {loading && !task ? (
          <Text style={[styles.centerHint, { color: theme.textTertiary }]}>正在读取云端任务与事件…</Text>
        ) : !task ? (
          <EmptyState
            icon={ListChecks}
            title="云端任务不存在"
            subtitle={error ?? "它可能已被删除，或链接中的设备与任务 id 不完整。"}
            actionLabel="返回任务列表"
            onAction={() => router.back()}
          />
        ) : (
          <>
            <View style={styles.titleBlock}>
              <Text style={[styles.title, { color: theme.text }]}>{title}</Text>
              <View style={styles.metaRow}>
                <StatusDot color={dotColor} size={8} />
                <Text style={[styles.meta, { color: theme.textSecondary }]}>
                  {taskStatusLabel(status)} · {task.deviceName || "未知设备"}
                </Text>
                <Pill label="云端只读" tone="neutral" />
              </View>
              <Text style={[styles.meta, { color: theme.textTertiary }]} numberOfLines={2}>
                {basename(task.workspacePath)} · 第 {task.round ?? 0} 轮 · 更新于 {formatRelativeTime(task.updatedAt)}
              </Text>
            </View>

            <View style={[styles.promptCard, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
              <Text style={[styles.sectionLabel, { color: theme.textTertiary }]}>原始指令</Text>
              <Text style={[styles.prompt, { color: theme.text }]} selectable>
                {task.prompt}
              </Text>
            </View>

            {detail && detail.followUps.length > 0 ? (
              <View style={styles.section}>
                <Text style={[styles.sectionLabel, { color: theme.textSecondary }]}>历史追问</Text>
                {detail.followUps.map((item) => (
                  <View
                    key={item.id}
                    style={[styles.followUp, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}
                  >
                    <Text style={[styles.followUpMeta, { color: theme.textTertiary }]}>
                      {formatRelativeTime(item.createdAt)}
                    </Text>
                    <Text style={[styles.prompt, { color: theme.textSecondary }]}>{item.prompt}</Text>
                  </View>
                ))}
              </View>
            ) : null}

            <View style={styles.section}>
              <View style={styles.sectionHeading}>
                <Text style={[styles.sectionLabel, { color: theme.textSecondary }]}>执行事件</Text>
                {hasMore ? (
                  <Button
                    label={loadingOlder ? "加载中…" : "加载更早事件"}
                    variant="ghost"
                    size="sm"
                    disabled={loadingOlder || !beforeSeq}
                    onPress={() => void loadOlder()}
                  />
                ) : null}
              </View>
              {timeline.items.length === 0 ? (
                <Text style={[styles.centerHint, { color: theme.textTertiary }]}>
                  暂未同步可展示的执行事件；任务轮次与审批资料仍会保留。
                </Text>
              ) : (
                <TaskConversation
                  initialPrompt={task.prompt}
                  taskStatus={task.status}
                  timeline={timeline}
                  approvals={approvals}
                  busy={false}
                  taskTerminal={!isTaskActive(status)}
                  onResolveApproval={() => undefined}
                  onResolvePlan={() => undefined}
                />
              )}
              {rawEvents.length > 0 ? (
                <Button
                  label={showRawEvents ? "收起原始事件" : `查看原始事件（${rawEvents.length}）`}
                  variant="ghost"
                  size="sm"
                  onPress={() => setShowRawEvents((value) => !value)}
                />
              ) : null}
              {showRawEvents
                ? rawEvents.map(({ seq, event }) => (
                    <View key={seq} style={[styles.rawEvent, { borderColor: theme.border }]}>
                      <Text style={[styles.rawType, { color: theme.textSecondary }]} numberOfLines={1}>
                        #{seq} · {event.type}
                      </Text>
                      <Text style={[styles.rawSummary, { color: theme.textTertiary }]} numberOfLines={3}>
                        {describeEvent(event) ?? stringifyEvent(event)}
                      </Text>
                    </View>
                  ))
                : null}
            </View>

            {missingApprovals.length > 0 ? (
              <View style={styles.section}>
                <Button
                  label={
                    showMissingApprovals
                      ? "收起其他审批记录"
                      : `其他审批记录（${missingApprovals.length}）`
                  }
                  variant="ghost"
                  size="sm"
                  onPress={() => setShowMissingApprovals((value) => !value)}
                />
                {/* 云端审批表里已允许/已拒绝的记录默认收起，避免手机上满屏审批卡片 */}
                {showMissingApprovals
                  ? missingApprovals.map((approval) => (
                      <View
                        key={approval.approvalId}
                        style={[styles.approvalFallback, { borderColor: theme.border }]}
                      >
                        <Text style={[styles.prompt, { color: theme.text }]} numberOfLines={2}>
                          {approval.summary}
                        </Text>
                        <Text style={[styles.meta, { color: theme.textTertiary }]}>
                          状态：{approvalStatusLabel(approval.status)}
                        </Text>
                      </View>
                    ))
                  : null}
              </View>
            ) : null}

            <View style={[styles.readonlyFoot, { borderTopColor: theme.border }]}>
              <LockKeyhole size={15} color={theme.textTertiary} />
              <Text style={[styles.readonlyText, { color: theme.textTertiary }]}>
                云端历史不能用于远程控制；设备上线后可在实时任务页继续操作。
              </Text>
            </View>
            <Button
              label="返回云端任务列表"
              variant="secondary"
              icon={Cloud}
              onPress={() => router.back()}
            />
          </>
        )}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: spacing.l, paddingBottom: spacing.xxl, gap: spacing.m },
  centerHint: { ...typeScale.footnote, textAlign: "center", paddingVertical: spacing.xl },
  titleBlock: { gap: spacing.s, paddingTop: spacing.xs },
  title: { ...typeScale.headline, fontWeight: "700", lineHeight: 27 },
  metaRow: { flexDirection: "row", alignItems: "center", gap: spacing.s, flexWrap: "wrap" },
  meta: { ...typeScale.footnote, flexShrink: 1 },
  promptCard: { borderRadius: radius.l, borderWidth: StyleSheet.hairlineWidth, padding: spacing.m, gap: 6 },
  prompt: { ...typeScale.callout, lineHeight: 21 },
  section: { gap: spacing.s },
  sectionHeading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  sectionLabel: { ...typeScale.footnote, fontWeight: "700" },
  followUp: { borderRadius: radius.m, borderWidth: StyleSheet.hairlineWidth, padding: spacing.m, gap: 4 },
  followUpMeta: { ...typeScale.caption },
  approvalFallback: { borderRadius: radius.m, borderWidth: StyleSheet.hairlineWidth, padding: spacing.m, gap: 6 },
  rawEvent: { borderRadius: radius.s, borderWidth: StyleSheet.hairlineWidth, padding: spacing.s, gap: 3 },
  rawType: { fontFamily: "Menlo", fontSize: 11, fontWeight: "600" },
  rawSummary: { ...typeScale.caption, lineHeight: 17 },
  readonlyFoot: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: spacing.m
  },
  readonlyText: { ...typeScale.caption, flex: 1, lineHeight: 18 }
});
