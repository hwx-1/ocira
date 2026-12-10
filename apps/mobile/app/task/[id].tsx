import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import {
  ChevronRight,
  FileDiff,
  GitBranch,
  ListChecks,
  RefreshCw,
  Send,
  Square,
  Terminal
} from "lucide-react-native";
import { ApprovalCard } from "@/components/ApprovalCard";
import { DiffView } from "@/components/DiffView";
import {
  Appear,
  Banner,
  Button,
  Card,
  EmptyState,
  Field,
  Header,
  IconButton,
  IconTile,
  KeyValue,
  Pill,
  PressableScale,
  Screen,
  SectionTitle,
  toneColors
} from "@/components/ui";
import {
  basename,
  describeEvent,
  eventTone,
  formatRelativeTime,
  isTaskActive,
  jobStatusLabel,
  taskStatusLabel,
  taskStatusTone
} from "@/lib/format";
import type {
  BackgroundJobInfo,
  DaemonEvent,
  GitStatusResult,
  JobOutputResult,
  TaskEventsResult,
  WorktreeDiffResult
} from "@/lib/types";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { monoFont, pressScale, radius, spacing, typeScale } from "@/theme/tokens";

interface TimelineItem {
  seq: number;
  event: DaemonEvent;
}

const MAX_JOB_OUTPUT_BYTES = 8000;

export default function TaskDetailScreen() {
  const router = useRouter();
  const { theme } = useTheme();
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const taskId = Array.isArray(params.id) ? params.id[0] : params.id ?? "";

  const {
    tasks,
    archivedTasks,
    approvals,
    peerOnline,
    active,
    request,
    subscribeEvents,
    followUp,
    cancelTask,
    resolveApproval
  } = useRemote();

  const task = useMemo(
    () => [...tasks, ...archivedTasks].find((item) => item.id === taskId) ?? null,
    [archivedTasks, taskId, tasks]
  );
  const taskApprovals = useMemo(() => approvals.filter((item) => item.taskId === taskId), [approvals, taskId]);

  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const [jobs, setJobs] = useState<BackgroundJobInfo[]>([]);
  const [jobOutputs, setJobOutputs] = useState<Record<string, string>>({});
  const [worktreeDiff, setWorktreeDiff] = useState<WorktreeDiffResult | null>(null);
  const [gitStatus, setGitStatus] = useState<GitStatusResult | null>(null);
  const [gitDiff, setGitDiff] = useState("");
  const [changesLoaded, setChangesLoaded] = useState(false);
  const [loadingChanges, setLoadingChanges] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadTimeline = useCallback(async () => {
    if (!peerOnline || !taskId) return;
    try {
      const result = await request<TaskEventsResult>("task.events", { taskId, limit: 300 });
      setTimeline((result.events ?? []).map((record) => ({ seq: record.seq, event: record.event })));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [peerOnline, request, taskId]);

  const loadJobs = useCallback(async () => {
    if (!peerOnline || !taskId) return;
    try {
      const list = await request<BackgroundJobInfo[]>("job.list", { taskId, limit: 20 });
      setJobs(list ?? []);
    } catch {
      // 后台命令列表失败不影响主流程
    }
  }, [peerOnline, request, taskId]);

  useEffect(() => {
    void loadTimeline();
    void loadJobs();
  }, [loadJobs, loadTimeline]);

  useEffect(
    () =>
      subscribeEvents((event) => {
        if (event.taskId !== taskId) return;
        const seq = typeof event.seq === "number" ? event.seq : Date.now();
        setTimeline((prev) => {
          if (prev.some((item) => item.seq === seq)) return prev;
          return [...prev, { seq, event }].sort((a, b) => a.seq - b.seq);
        });
        if (event.type.startsWith("job.")) void loadJobs();
      }),
    [loadJobs, subscribeEvents, taskId]
  );

  const loadChanges = useCallback(async () => {
    if (!task || !peerOnline) return;
    setLoadingChanges(true);
    setError(null);
    try {
      if (task.isolation === "worktree") {
        const result = await request<WorktreeDiffResult>("worktree.diff", { taskId: task.id });
        setWorktreeDiff(result);
      } else {
        const [status, diff] = await Promise.all([
          request<GitStatusResult>("git.status", { cwd: task.workspacePath }),
          request<{ diff: string }>("git.diff", { cwd: task.workspacePath })
        ]);
        setGitStatus(status);
        setGitDiff(diff.diff ?? "");
      }
      setChangesLoaded(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingChanges(false);
    }
  }, [peerOnline, request, task]);

  const loadJobOutput = async (jobId: string) => {
    try {
      const result = await request<JobOutputResult>("job.output", {
        jobId,
        offset: 0,
        maxBytes: MAX_JOB_OUTPUT_BYTES
      });
      setJobOutputs((prev) => ({ ...prev, [jobId]: result.content ?? "" }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFollowUp = async () => {
    const text = prompt.trim();
    if (!task || !text) return;
    setBusy(true);
    setError(null);
    try {
      await followUp(task.id, text);
      setPrompt("");
      await loadTimeline();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (!task) return;
    setBusy(true);
    setError(null);
    try {
      await cancelTask(task.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResolve = async (approvalId: string, approved: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await resolveApproval(approvalId, approved);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const timelineRows = useMemo(
    () =>
      timeline
        .map((item) => ({ seq: item.seq, text: describeEvent(item.event), event: item.event }))
        .filter((row): row is { seq: number; text: string; event: DaemonEvent } => row.text !== null),
    [timeline]
  );

  if (!task) {
    return (
      <Screen>
        <Header title="任务详情" onBack={() => router.back()} />
        <EmptyState
          icon={ListChecks}
          title="任务不存在"
          subtitle="它可能已被归档清理，或当前配对的桌面端与列表不是同一台。"
          actionLabel="返回任务列表"
          onAction={() => router.back()}
        />
      </Screen>
    );
  }

  const activeTask = isTaskActive(task.status);

  return (
    <Screen>
      <Header
        title="任务详情"
        subtitle={basename(task.workspacePath)}
        onBack={() => router.back()}
        right={
          <IconButton
            icon={RefreshCw}
            label="刷新"
            variant="soft"
            onPress={() => {
              void loadTimeline();
              void loadJobs();
              if (changesLoaded) void loadChanges();
            }}
            disabled={!peerOnline}
          />
        }
      />

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {!active ? <Banner text="桌面端当前离线，显示的是上次同步的内容。" tone="amber" /> : null}
        {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}

        <Appear>
          <Card variant="plain">
            <View style={styles.metaRow}>
              <Pill label={taskStatusLabel(task.status)} tone={taskStatusTone(task.status)} dot />
              {task.modelName ? <Pill label={task.modelName} tone="neutral" /> : null}
              {task.isolation === "worktree" ? <Pill label="工作树隔离" tone="blue" /> : null}
            </View>
            <Text style={[styles.prompt, { color: theme.text }]}>{task.prompt}</Text>
            <View style={styles.infoGrid}>
              <KeyValue label="工作区" value={task.workspacePath} />
              {task.branchName ? <KeyValue label="分支" value={`${task.branchName}（基线 ${task.baseRef ?? "HEAD"}）`} /> : null}
              <KeyValue label="轮次 / 更新" value={`第 ${task.round} 轮 · ${formatRelativeTime(task.updatedAt)}`} />
            </View>
            {activeTask ? (
              <Button label="停止任务" variant="danger" size="lg" icon={Square} onPress={() => void handleCancel()} loading={busy} />
            ) : null}
          </Card>
        </Appear>

        {taskApprovals.length > 0 ? (
          <Appear delay={60}>
            <Card style={{ borderColor: theme.amberBorder, backgroundColor: theme.amberBg }}>
              <SectionTitle icon={ListChecks}>待审批</SectionTitle>
              {taskApprovals.map((approval) => (
                <ApprovalCard
                  key={approval.approvalId}
                  approval={approval}
                  busy={busy}
                  onResolve={(approved) => void handleResolve(approval.approvalId, approved)}
                />
              ))}
            </Card>
          </Appear>
        ) : null}

        <Appear delay={120}>
          <Card>
            <SectionTitle icon={Send}>追加指令</SectionTitle>
            <Field
              value={prompt}
              onChangeText={setPrompt}
              placeholder={activeTask ? "执行中追加：本轮结束后自动续跑" : "继续让桌面端在这个任务上工作"}
              multiline
              maxLength={4000}
            />
            <Button
              label="追加"
              icon={Send}
              onPress={() => void handleFollowUp()}
              loading={busy}
              disabled={!peerOnline || !prompt.trim()}
            />
          </Card>
        </Appear>

        <Appear delay={180}>
          <Card>
            <SectionTitle
              icon={FileDiff}
              right={
                <IconButton
                  icon={FileDiff}
                  label="加载变更"
                  onPress={() => void loadChanges()}
                  disabled={!peerOnline || loadingChanges}
                  variant="soft"
                  size={16}
                />
              }
            >
              变更
            </SectionTitle>
            {!changesLoaded ? (
              <Button
                label={loadingChanges ? "正在读取…" : "查看变更"}
                variant="secondary"
                onPress={() => void loadChanges()}
                disabled={!peerOnline || loadingChanges}
              />
            ) : task.isolation === "worktree" ? (
              worktreeDiff ? (
                <>
                  <View style={styles.metaRow}>
                    <GitBranch size={14} color={theme.textSecondary} strokeWidth={2} />
                    <Text style={[styles.metaText, { color: theme.textSecondary }]} numberOfLines={1}>
                      {worktreeDiff.branch} · {worktreeDiff.changedFiles} 个文件
                    </Text>
                  </View>
                  {worktreeDiff.diffStat ? (
                    <Text style={[styles.diffStat, { color: theme.textTertiary }]}>{worktreeDiff.diffStat}</Text>
                  ) : null}
                  <DiffView diff={worktreeDiff.diff} />
                </>
              ) : (
                <Text style={[styles.metaText, { color: theme.textTertiary }]}>没有可展示的工作树变更</Text>
              )
            ) : (
              <>
                <Text style={[styles.metaText, { color: theme.textSecondary }]}>
                  {gitStatus?.branch ? `分支 ${gitStatus.branch}` : "工作区"}
                  {gitStatus?.files ? ` · ${gitStatus.files.length} 个文件有改动` : ""}
                </Text>
                <DiffView diff={gitDiff} />
              </>
            )}
          </Card>
        </Appear>

        {jobs.length > 0 ? (
          <Appear delay={240}>
            <Card>
              <SectionTitle icon={Terminal}>后台命令</SectionTitle>
              {jobs.map((job) => (
                <View key={job.id} style={[styles.jobRow, { borderColor: theme.border }]}>
                  <View style={styles.metaRow}>
                    <IconTile icon={Terminal} size={28} />
                    <Text style={[styles.jobCommand, { color: theme.text }]} numberOfLines={2}>
                      {job.command}
                    </Text>
                  </View>
                  <View style={styles.metaRow}>
                    <Pill
                      label={jobStatusLabel(job.status)}
                      tone={
                        job.status === "completed"
                          ? "green"
                          : job.status === "running"
                            ? "blue"
                            : job.status === "failed"
                              ? "red"
                              : "neutral"
                      }
                    />
                    {job.exitCode !== null ? (
                      <Text style={[styles.metaText, { color: theme.textTertiary }]}>退出码 {job.exitCode}</Text>
                    ) : null}
                    <View style={styles.flex} />
                    <PressableScale
                      accessibilityLabel="查看输出"
                      onPress={() => void loadJobOutput(job.id)}
                      scaleTo={pressScale.strong}
                      hitSlop={8}
                      style={styles.linkRow}
                    >
                      <Text style={[styles.link, { color: theme.blue }]}>
                        {jobOutputs[job.id] === undefined ? "查看输出" : "重新读取"}
                      </Text>
                      <ChevronRight size={13} color={theme.blue} strokeWidth={2.2} />
                    </PressableScale>
                  </View>
                  {jobOutputs[job.id] !== undefined ? (
                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      style={[styles.output, { backgroundColor: theme.bg, borderColor: theme.border }]}
                    >
                      <Text style={[styles.outputText, { color: theme.textSecondary }]}>
                        {jobOutputs[job.id] || "（暂无输出）"}
                      </Text>
                    </ScrollView>
                  ) : null}
                </View>
              ))}
            </Card>
          </Appear>
        ) : null}

        <Appear delay={300}>
          <Card>
            <SectionTitle>执行时间线</SectionTitle>
            {timelineRows.length === 0 ? (
              <Text style={[styles.metaText, { color: theme.textTertiary }]}>
                {peerOnline ? "暂时没有事件" : "桌面端上线后自动同步事件"}
              </Text>
            ) : (
              <View style={styles.timeline}>
                {timelineRows.map((row, index) => {
                  const color = toneColors(theme, eventTone(row.event)).fg;
                  const last = index === timelineRows.length - 1;
                  return (
                    <View key={row.seq} style={styles.timelineRow}>
                      <View style={styles.timelineRail}>
                        <View style={[styles.dot, { backgroundColor: color }]} />
                        {!last ? <View style={[styles.rail, { backgroundColor: theme.border }]} /> : null}
                      </View>
                      <Text style={[styles.timelineText, { color: theme.text }]}>{row.text}</Text>
                    </View>
                  );
                })}
              </View>
            )}
          </Card>
        </Appear>

        <Text style={[styles.footer, { color: theme.textTertiary }]}>
          {basename(task.workspacePath)} · {task.id}
        </Text>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: spacing.l, paddingTop: spacing.m, paddingBottom: spacing.xxl, gap: spacing.m },
  prompt: { ...typeScale.title, fontSize: 19, lineHeight: 26 },
  metaRow: { flexDirection: "row", alignItems: "center", gap: spacing.s, flexWrap: "wrap" },
  metaText: { ...typeScale.caption, fontWeight: "400" },
  infoGrid: { gap: spacing.m },
  diffStat: { fontFamily: monoFont, fontSize: 11 },
  jobRow: {
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m,
    gap: spacing.s
  },
  jobCommand: { flex: 1, fontFamily: monoFont, fontSize: 12, lineHeight: 17 },
  linkRow: { flexDirection: "row", alignItems: "center", gap: 2 },
  link: { ...typeScale.caption, fontWeight: "600" },
  output: {
    borderRadius: radius.s,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.s,
    paddingVertical: 8,
    maxHeight: 200
  },
  outputText: { fontFamily: monoFont, fontSize: 11.5, lineHeight: 17 },
  timeline: { gap: 0 },
  timelineRow: { flexDirection: "row", alignItems: "flex-start", gap: spacing.m },
  timelineRail: { width: 9, alignItems: "center", alignSelf: "stretch" },
  dot: { width: 9, height: 9, borderRadius: radius.pill, marginTop: 5 },
  rail: { width: StyleSheet.hairlineWidth, flex: 1, marginVertical: 3 },
  timelineText: { flex: 1, ...typeScale.footnote, lineHeight: 19, paddingBottom: spacing.m },
  footer: { ...typeScale.caption, fontWeight: "400", textAlign: "center", paddingTop: spacing.s }
});
