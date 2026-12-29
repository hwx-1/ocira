import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { ListChecks } from "lucide-react-native";
import { DetailBanner } from "@/components/DetailBanner";
import { TopBar } from "@/components/ChatChrome";
import { TaskConversation } from "@/tasks/TaskConversation";
import { Banner, Button, EmptyState, Pill, Screen, Sheet, StatusDot, toneColors } from "@/components/ui";
import { basename, describeEvent, formatRelativeTime, isTaskActive, taskStatusLabel, taskStatusTone } from "@/lib/format";
import { applyTaskEvents, createEmptyTimeline } from "@/tasks/task-timeline";
import { useHistoryPages } from "@/network/history-pages";
import { taskProjectPath } from "@/tasks/task-project-groups";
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
import { monoFont, radius, spacing, typeScale } from "@/theme/tokens";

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

const eventKey = (record: CloudTaskEventView) => record.seq;

export default function CloudTaskDetailScreen() {
  const router = useRouter();
  const goBack = () => router.canGoBack() ? router.back() : router.replace("/(tabs)/tasks");
  const { api, session } = useSession();
  const params = useLocalSearchParams<{ deviceId?: string | string[]; taskId?: string | string[] }>();
  const deviceId = Array.isArray(params.deviceId) ? params.deviceId[0] ?? "" : params.deviceId ?? "";
  const taskId = Array.isArray(params.taskId) ? params.taskId[0] ?? "" : params.taskId ?? "";
  if (!session) return null;
  if (!deviceId || !taskId) return (
    <Screen bottomInset>
      <TopBar title="云端任务详情" onBack={goBack} />
      <EmptyState icon={ListChecks} title="任务链接不完整" subtitle="链接缺少设备或任务 ID。"
        actionLabel="返回任务列表" onAction={goBack} />
    </Screen>
  );
  return (
    <CloudRecord key={JSON.stringify([api.getServerUrl(), session.user.id, deviceId, taskId])}
      deviceId={deviceId} taskId={taskId} goBack={goBack} />
  );
}

function CloudRecord({ deviceId, taskId, goBack }: { deviceId: string; taskId: string; goBack: () => void }) {
  const { theme } = useTheme();
  const { api } = useSession();
  const [detail, setDetail] = useState<CloudTaskDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [historyReset, setHistoryReset] = useState(0);
  const [showRawEvents, setShowRawEvents] = useState(false);
  const [showMissingApprovals, setShowMissingApprovals] = useState(false);

  // Fetch in parallel, but never hide a readable task or its approvals just
  // because the (often much larger) event history failed or is still loading.
  useEffect(() => {
    const request = new AbortController();
    setDetailError(null);
    void api.fetchCloudTask(deviceId, taskId, request.signal).then((next) => {
      if (request.signal.aborted) return;
      if (next.task?.deviceId !== deviceId || next.task.id !== taskId) {
        throw new Error("返回的任务与当前链接不符，请重新加载。");
      }
      setDetail(next);
    }).catch((err) => {
      if (!request.signal.aborted) setDetailError(err instanceof Error ? err.message : String(err));
    });
    return () => request.abort();
  }, [api, deviceId, taskId, attempt, historyReset]);

  const eventRevision = useRef(0);
  const fetchEvents = useCallback(async (beforeSeq: number | null, signal: AbortSignal) => {
    const page = await api.fetchCloudTaskEvents(deviceId, taskId, { limit: PAGE_SIZE, beforeSeq, signal });
    if (page.events.some((event) => event.taskId !== taskId)) throw new Error("事件与当前任务不符，请重新加载。");
    if (!signal.aborted && beforeSeq !== null && eventRevision.current !== (page.historyRevision ?? 0)) {
      setDetail(null);
      // A revision change invalidates both views. A manual detail retry only
      // retries that request and keeps the event list and its own retry action.
      setHistoryReset(n => n + 1);
      return { rows: [], next: null };
    }
    if (!signal.aborted) eventRevision.current = page.historyRevision ?? 0;
    return { rows: page.events, next: page.hasMore ? page.nextBeforeSeq : null };
  }, [api, deviceId, taskId, historyReset]);
  const history = useHistoryPages(fetchEvents, eventKey);
  const rawEvents = useMemo(() => [...history.rows].sort((a, b) => a.seq - b.seq), [history.rows]);
  const timeline = useMemo(() => applyTaskEvents(createEmptyTimeline(true),
    rawEvents.map(({ seq, event }) => ({ ...(event as DaemonEvent), seq }))), [rawEvents]);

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
  const task = detail?.task;
  const simple = theme.monochrome;
  const title = task?.title?.trim() || task?.prompt || "云端任务";
  // 云端只存字符串状态；与本地 TaskStatus 同名取值，直接按同一套文案映射。
  const status = (task?.status ?? "") as TaskStatus;
  const tone = task ? taskStatusTone(status) : "neutral";
  const dotColor = tone === "neutral" ? theme.textTertiary : toneColors(theme, tone).fg;

  return (
    <Screen bottomInset>
      <TopBar title={simple ? "云端记录" : "云端任务详情"} subtitle={simple ? "只读" : undefined} onBack={goBack} />
      <ScrollView
        contentContainerStyle={[styles.content, simple && { paddingHorizontal: 21, paddingTop: 12, gap: 19 }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {!task && detailError ? (
          <EmptyState
            icon={ListChecks}
            title="无法读取云端任务"
            subtitle={detailError}
            actionLabel="重新加载任务"
            onAction={() => setAttempt((n) => n + 1)}
          />
        ) : !task ? (
          <Text accessibilityLiveRegion="polite" style={[styles.centerHint, { color: theme.textSecondary }]}>
            正在读取云端任务…
          </Text>
        ) : (
          <>
            {simple ? <View style={{ gap: 10 }}>
              <Text accessibilityRole="header" style={[typeScale.title, { color: theme.text }]} selectable>{title}</Text>
              <Text style={[typeScale.footnote, { color: theme.textSecondary }]}>{[
                taskStatusLabel(status), task.workspaceName || basename(taskProjectPath(task.workspacePath)),
                task.deviceName || "未知设备", task.round && "第 " + task.round + " 轮", formatRelativeTime(task.updatedAt)
              ].filter(Boolean).join(" · ")}</Text>
            </View> : <>
            <DetailBanner art="cloud" title={title}
              detail={`${task.workspaceName || basename(taskProjectPath(task.workspacePath)) || "未归类项目"} · 第 ${task.round ?? 0} 轮 · ${formatRelativeTime(task.updatedAt)}`} />
            <View style={styles.metaRow}>
              <StatusDot color={dotColor} size={8} />
              <Text style={[styles.meta, { color: theme.textSecondary }]}>{taskStatusLabel(status)} · {task.deviceName || "未知设备"}</Text>
              <Pill label="云端只读" tone="blue" />
            </View>
            <Text style={[styles.meta, { color: theme.textSecondary }]}>这是上次同步的记录。打开实时任务可追问、审批或停止执行。</Text>
            </>}
            {(!simple || task.prompt.trim() !== title) && <View style={[styles.promptBlock, { borderColor: theme.border, backgroundColor: simple ? theme.bg : theme.bgElevated },
              simple && { borderWidth: 0, borderRadius: 0, borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 0, paddingBottom: 0 }]}>
              <Text style={[styles.sectionLabel, { color: theme.textTertiary }]}>原始指令</Text>
              <Text style={[styles.prompt, { color: theme.text }]} selectable>
                {task.prompt}
              </Text>
            </View>}

            {detail && detail.followUps.length > 0 ? (
              <View style={styles.section}>
                <Text style={[styles.sectionLabel, { color: theme.textSecondary }]}>历史追问</Text>
                {detail.followUps.map((item) => (
                  <View
                    key={item.id}
                    style={[styles.followUp, { borderColor: theme.border }]}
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
                <Text style={[styles.sectionLabel, { color: theme.textSecondary }]}>{simple ? "执行记录" : "执行事件"}</Text>
                {history.next !== null && !history.error ? (
                  <Button
                    label={history.busy ? "加载中…" : "加载更早事件"}
                    variant="ghost"
                    size="sm"
                    loading={history.busy !== null}
                    onPress={() => void history.load("older")}
                  />
                ) : null}
              </View>
              {history.error ? (
                <>
                  <Banner text={history.error.message} tone="red" />
                  <Button label={history.error.mode === "older" ? "重试加载更早事件" : "重新加载事件"}
                    variant="ghost" size="sm" onPress={() => void history.load(history.error?.mode)} />
                </>
              ) : null}
              {timeline.items.length === 0 ? (
                history.error ? null : (
                  <Text accessibilityLiveRegion="polite" style={[styles.centerHint, { color: theme.textSecondary }]}>
                    {history.busy ? "正在读取执行事件…" : "暂未同步可展示的执行事件。"}
                  </Text>
                )
              ) : (
                <TaskConversation
                  taskStatus={task.status}
                  timeline={timeline}
                  approvals={approvals}
                  busy={false}
                  readOnly
                  taskTerminal={!isTaskActive(status)}
                  onResolveApproval={() => undefined}
                  onResolvePlan={() => undefined}
                />
              )}
              {rawEvents.length > 0 ? (
                <Button label={`原始事件（${rawEvents.length}）`} variant="ghost" size="sm" onPress={() => setShowRawEvents(true)} />
              ) : null}
            </View>
            {missingApprovals.length > 0 ? (
              <Button label={`其他审批记录（${missingApprovals.length}）`} variant="ghost" size="sm" onPress={() => setShowMissingApprovals(true)} />
            ) : null}

          </>
        )}
      </ScrollView>
      <Sheet art="files" visible={showRawEvents} onClose={() => setShowRawEvents(false)} title="原始事件">
        <ScrollView contentContainerStyle={styles.content}>
          {rawEvents.map(({ seq, event }) => (
            <View key={seq} style={[styles.rawEvent, { borderColor: theme.border }]}>
              <Text style={[styles.rawType, { color: theme.textSecondary }]} numberOfLines={1}>#{seq} · {String(event.type ?? "未知事件")}</Text>
              <Text style={[styles.rawSummary, { color: theme.textTertiary }]} selectable>
                {describeEvent(event as DaemonEvent) ?? stringifyEvent(event as DaemonEvent)}
              </Text>
            </View>
          ))}
        </ScrollView>
      </Sheet>
      <Sheet art="review" visible={showMissingApprovals} onClose={() => setShowMissingApprovals(false)} title="其他审批记录">
        <ScrollView contentContainerStyle={styles.content}>
          {missingApprovals.map((approval) => (
            <View key={approval.approvalId} style={[styles.approvalFallback, { borderColor: theme.border }]}>
              <Text style={[styles.prompt, { color: theme.text }]}>{approval.summary}</Text>
              <Text style={[styles.meta, { color: theme.textTertiary }]}>状态：{approvalStatusLabel(approval.status)}</Text>
            </View>
          ))}
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: spacing.l, paddingBottom: spacing.xxl, gap: spacing.m },
  centerHint: { ...typeScale.footnote, textAlign: "center", paddingVertical: spacing.xl },
  metaRow: { flexDirection: "row", alignItems: "center", gap: spacing.s, flexWrap: "wrap" },
  meta: { ...typeScale.footnote, flexShrink: 1 },
  promptBlock: { borderWidth: 1, borderRadius: radius.m, padding: spacing.l, gap: 8 },
  prompt: { ...typeScale.body },
  section: { gap: spacing.s },
  sectionHeading: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" },
  sectionLabel: { ...typeScale.callout, fontWeight: "600" },
  followUp: { borderTopWidth: StyleSheet.hairlineWidth, paddingVertical: spacing.m, gap: 4 },
  followUpMeta: { ...typeScale.caption },
  approvalFallback: { borderTopWidth: StyleSheet.hairlineWidth, paddingVertical: spacing.m, gap: 6 },
  rawEvent: { borderTopWidth: StyleSheet.hairlineWidth, paddingVertical: spacing.s, gap: 3 },
  rawType: { fontFamily: monoFont, fontSize: 11, fontWeight: "600" },
  rawSummary: { ...typeScale.caption, lineHeight: 17 },
});
