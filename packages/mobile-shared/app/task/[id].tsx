import { KeyboardViewport, useTailLayout } from "@/navigation/KeyboardViewport";
import { useSheetExit } from "@/navigation/useSheetExit";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import {
  Keyboard,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View
} from "react-native";
import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  FileCode,
  GitBranch,
  ListChecks,
  Monitor,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Terminal,
  Trash2
} from "lucide-react-native";
import { AttachmentPicker } from "@/media/AttachmentPicker";
import { BotReviewCard } from "@/tasks/BotReviewCard";
import { CircleButton, ListRow, PillComposer, SectionLabel, TopBar } from "@/components/ChatChrome";
import { DiffView } from "@/tasks/DiffView";
import { FloatingApprovalDock } from "@/tasks/FloatingApprovalDock";
import { FollowUpQueue } from "@/tasks/FollowUpQueue";
import { TaskConversation } from "@/tasks/TaskConversation";
import { TaskModelPicker } from "@/tasks/TaskModelPicker";
import {
  Banner,
  Button,
  EmptyState,
  Field,
  Pill,
  PressableScale,
  Screen,
  Sheet,
  StatusDot,
  Toggle,
  toneColors
} from "@/components/ui";
import { ensureUploadedImages, type PickedImage } from "@/media/attachments";
import { currentBotReview } from "@/tasks/bot-review";
import {
  basename,
  formatRelativeTime,
  isTaskActive,
  jobStatusLabel,
  taskAttentionLabel,
  taskStatusLabel,
  taskStatusTone
} from "@/lib/format";
import {
  applyTaskEvents,
  createEmptyTimeline,
  type TaskTimelineState
} from "@/tasks/task-timeline";
import { prefs } from "@/lib/storage";
import { useVoiceInput } from "@/media/use-voice-input";
import type {
  BackgroundJobInfo,
  DaemonEvent,
  GitStatusResult,
  JobOutputResult,
  QueuedFollowUp,
  TaskEventsResult,
  WorktreeDiffResult
} from "@/lib/types";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { monoFont, pressScale, radius, spacing, typeScale } from "@/theme/tokens";

const PAGE_SIZE = 160;
const MAX_JOB_OUTPUT_BYTES = 8000;

export default function TaskDetailScreen() {
  const router = useRouter();
  const goBack = () => router.canGoBack() ? router.back() : router.replace("/(tabs)/tasks");
  const { theme } = useTheme();
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const taskId = Array.isArray(params.id) ? params.id[0] : params.id ?? "";

  const {
    active,
    tasks,
    archivedTasks,
    approvals,
    peerOnline,
    taskModels,
    capabilities,
    request,
    subscribeEvents,
    followUp,
    cancelTask,
    resolveApproval,
    uploadAttachment,
    listFollowUps,
    updateFollowUp,
    deleteFollowUp,
    prioritizeFollowUp,
    renameTask,
    setPlanApproval,
    archiveTask
  } = useRemote();

  const task = useMemo(
    () => [...tasks, ...archivedTasks].find((item) => item.id === taskId) ?? null,
    [archivedTasks, taskId, tasks]
  );
  const taskApprovals = useMemo(() => approvals.filter((item) => item.taskId === taskId), [approvals, taskId]);
  const attention = task ? taskAttentionLabel(task, taskApprovals) : null;

  const [timeline, setTimeline] = useState<TaskTimelineState>(() => createEmptyTimeline());
  const eventRecordsRef = useRef<Map<number, DaemonEvent>>(new Map());
  const [hasMore, setHasMore] = useState(false);
  const [nextBeforeSeq, setNextBeforeSeq] = useState<number | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  /** 任务切换 / 新一轮首屏的代次；旧请求即使晚返回也不能写入当前任务。 */
  const historyGenerationRef = useRef(0);
  const historyTaskRef = useRef("");
  const viewingTaskIdRef = useRef(taskId);
  viewingTaskIdRef.current = taskId;
  const replayRebuildTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [queue, setQueue] = useState<QueuedFollowUp[]>([]);
  const [jobs, setJobs] = useState<BackgroundJobInfo[]>([]);
  const [jobOutputs, setJobOutputs] = useState<Record<string, string>>({});
  const [worktreeDiff, setWorktreeDiff] = useState<WorktreeDiffResult | null>(null);
  const [gitStatus, setGitStatus] = useState<GitStatusResult | null>(null);
  const [gitDiff, setGitDiff] = useState("");
  const [changesLoaded, setChangesLoaded] = useState(false);
  const [loadingChanges, setLoadingChanges] = useState(false);

  const receipt = task && currentBotReview(task);
  const returnAttemptId = receipt?.state === "returned" ? receipt.attemptId : undefined;
  const [{ text: prompt, attemptId: draftAttemptId }, setDraft] = useState<{ text: string; attemptId?: string }>({ text: "" });
  const setPrompt = useCallback((text: string) => {
    setDraft({ text, attemptId: text.trim() ? returnAttemptId : undefined });
  }, [returnAttemptId]);
  const [images, setImages] = useState<PickedImage[]>([]);
  const [followModelId, setFollowModelId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<"stop" | "apply" | "discard" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const menuExit = useSheetExit(() => setManageOpen(false));
  const [changesOpen, setChangesOpen] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [rejectingApproval, setRejectingApproval] = useState<string | null>(null);
  const [rejectFeedback, setRejectFeedback] = useState("");
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const pinnedRef = useRef(true);
  const lastSizedTimeline = useRef<TaskTimelineState | null>(null);
  const [jumpVisible, setJumpVisible] = useState(false);
  useEffect(() => {
    pinnedRef.current = true;
    lastSizedTimeline.current = null;
    setJumpVisible(false);
  }, [taskId]);
  const tailLayout = useTailLayout(scrollRef, pinnedRef, Platform.OS === "ios" ? 64 : 100, Platform.OS === "ios" ? setJumpVisible : undefined);

  const voice = useVoiceInput({
    value: prompt,
    onChangeText: setPrompt,
    onError: setError
  });

  const taskControl = capabilities.includes("remote.task-control.v1");
  const canUseComputer = capabilities.includes("remote.computer.v1");
  const activeTask = task ? isTaskActive(task.status) : false;

  useEffect(() => {
    void prefs.get<string>("last-task-model-id", "").then((saved) => {
      if (saved) setFollowModelId(saved);
    });
  }, []);

  useEffect(() => {
    if (!followModelId || taskModels.length === 0) return;
    const current = taskModels.find((model) => model.id === followModelId);
    if (!current?.available) setFollowModelId(null);
  }, [followModelId, taskModels]);

  const chooseFollowModel = useCallback((modelId: string | null) => {
    setFollowModelId(modelId);
    void prefs.set("last-task-model-id", modelId ?? "");
  }, []);

  const rebuildFromRecords = useCallback(() => {
    const events = [...eventRecordsRef.current.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, event]) => event);
    setTimeline(applyTaskEvents(createEmptyTimeline(true), events));
  }, []);

  const scheduleReplayRebuild = useCallback((forTaskId: string) => {
    if (replayRebuildTimerRef.current) return;
    replayRebuildTimerRef.current = setTimeout(() => {
      replayRebuildTimerRef.current = null;
      // 补拉可能晚于实时高水位到达；必须按 seq 排序整体重建，不能让 reducer 丢弃“较旧但缺失”的事件。
      if (historyTaskRef.current === forTaskId) rebuildFromRecords();
    }, 16);
  }, [rebuildFromRecords]);

  const isCurrentRequest = useCallback((requestedTaskId: string, generation: number) =>
    viewingTaskIdRef.current === requestedTaskId && historyGenerationRef.current === generation, []);

  const loadQueue = useCallback(async () => {
    if (!peerOnline || !taskId || !taskControl) return;
    const generation = historyGenerationRef.current;
    try {
      const items = await listFollowUps(taskId);
      if (isCurrentRequest(taskId, generation)) setQueue(items);
    } catch {
      // 旧宿主或瞬时错误不阻断会话主流程。
    }
  }, [isCurrentRequest, listFollowUps, peerOnline, taskControl, taskId]);

  const loadJobs = useCallback(async () => {
    if (!peerOnline || !taskId) return;
    const generation = historyGenerationRef.current;
    try {
      const items = await request<BackgroundJobInfo[]>("job.list", { taskId, limit: 20 });
      if (isCurrentRequest(taskId, generation)) setJobs(items ?? []);
    } catch {
      // 后台命令列表失败不影响主流程。
    }
  }, [isCurrentRequest, peerOnline, request, taskId]);

  const loadRecent = useCallback(async () => {
    if (!peerOnline || !taskId) return;
    const generation = historyTaskRef.current === taskId ? historyGenerationRef.current : historyGenerationRef.current + 1;
    historyTaskRef.current = taskId;
    historyGenerationRef.current = generation;
    setLoadingHistory(true);
    try {
      const result = await request<TaskEventsResult>("task.events", { taskId, tail: true, limit: PAGE_SIZE });
      if (viewingTaskIdRef.current !== taskId || historyGenerationRef.current !== generation || historyTaskRef.current !== taskId) return;
      // 首屏只重建本任务记录；请求期间收到的实时事件已在 map 中，不能被响应覆盖。
      for (const record of result.events ?? []) {
        const event = { ...record.event, seq: record.seq };
        if (!eventRecordsRef.current.has(record.seq)) eventRecordsRef.current.set(record.seq, event);
      }
      rebuildFromRecords();
      setHasMore(Boolean(result.hasMore));
      setNextBeforeSeq(result.nextBeforeSeq ?? null);
      setError(null);
    } catch (err) {
      if (viewingTaskIdRef.current !== taskId || historyGenerationRef.current !== generation || historyTaskRef.current !== taskId) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (historyGenerationRef.current === generation && historyTaskRef.current === taskId) setLoadingHistory(false);
    }
  }, [peerOnline, rebuildFromRecords, request, taskId]);

  const loadOlder = useCallback(async () => {
    if (!peerOnline || !taskId || !nextBeforeSeq || loadingOlder) return;
    const generation = historyGenerationRef.current;
    const requestedTaskId = taskId;
    if (Platform.OS === "ios") { pinnedRef.current = false; setJumpVisible(true); }
    setLoadingOlder(true);
    try {
      const result = await request<TaskEventsResult>("task.events", {
        taskId,
        beforeSeq: nextBeforeSeq,
        limit: PAGE_SIZE
      });
      if (viewingTaskIdRef.current !== requestedTaskId || historyGenerationRef.current !== generation || historyTaskRef.current !== requestedTaskId) return;
      for (const record of result.events ?? []) {
        eventRecordsRef.current.set(record.seq, { ...record.event, seq: record.seq });
      }
      rebuildFromRecords();
      setHasMore(Boolean(result.hasMore));
      setNextBeforeSeq(result.nextBeforeSeq ?? null);
    } catch (err) {
      if (viewingTaskIdRef.current !== requestedTaskId || historyGenerationRef.current !== generation || historyTaskRef.current !== requestedTaskId) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (historyGenerationRef.current === generation && historyTaskRef.current === requestedTaskId) setLoadingOlder(false);
    }
  }, [loadingOlder, nextBeforeSeq, peerOnline, rebuildFromRecords, request, taskId]);

  useEffect(() => {
    historyTaskRef.current = taskId;
    historyGenerationRef.current += 1;
    if (replayRebuildTimerRef.current) {
      clearTimeout(replayRebuildTimerRef.current);
      replayRebuildTimerRef.current = null;
    }
    eventRecordsRef.current.clear();
    setTimeline(createEmptyTimeline());
    setHasMore(false);
    setNextBeforeSeq(null);
    setLoadingHistory(false);
    setLoadingOlder(false);
    setChangesLoaded(false);
    setWorktreeDiff(null);
    setGitDiff("");
    setQueue([]);
    setJobs([]);
    setJobOutputs({});
    void loadRecent();
    void loadJobs();
    void loadQueue();
  }, [loadJobs, loadQueue, loadRecent]);

  useEffect(
    () =>
      subscribeEvents((event, opts) => {
        if (event.taskId !== taskId) return;
        const seq = typeof event.seq === "number" ? event.seq : null;
        const duplicate = seq !== null && eventRecordsRef.current.has(seq);
        if (duplicate) return;
        if (event.type === "task.round_recalled" || event.type === "task.turn_edited") {
          historyGenerationRef.current++;
          eventRecordsRef.current.clear();
          if (seq !== null) eventRecordsRef.current.set(seq, event);
          setTimeline(createEmptyTimeline());
          setHasMore(false);
          setNextBeforeSeq(null);
          setLoadingOlder(false);
          setQueue([]);
          setJobs([]);
          setJobOutputs({});
          void loadRecent();
          void loadJobs();
          void loadQueue();
          return;
        }
        if (seq !== null) eventRecordsRef.current.set(seq, event);
        if (opts?.replay) {
          scheduleReplayRebuild(taskId);
        } else {
          setTimeline((previous) => applyTaskEvents(previous, [event]));
          if (event.type === "job.started" || event.type === "job.finished") void loadJobs();
          if (event.type === "task.follow_ups_changed") void loadQueue();
        }
      }),
    [loadJobs, loadQueue, loadRecent, scheduleReplayRebuild, subscribeEvents, taskId]
  );

  useEffect(() => () => {
    if (replayRebuildTimerRef.current) clearTimeout(replayRebuildTimerRef.current);
  }, []);

  const loadChanges = useCallback(async () => {
    if (!task || !peerOnline) return;
    const generation = historyGenerationRef.current;
    const requestedTaskId = task.id;
    setLoadingChanges(true);
    setError(null);
    try {
      let nextWorktreeDiff: WorktreeDiffResult | null = null;
      let nextGitStatus: GitStatusResult | null = null;
      let nextGitDiff = "";
      if (task.isolation === "worktree") {
        nextWorktreeDiff = await request<WorktreeDiffResult>("worktree.diff", { taskId: requestedTaskId });
      } else {
        const [status, diff] = await Promise.all([
          request<GitStatusResult>("git.status", { cwd: task.workspacePath }),
          request<{ diff: string }>("git.diff", { cwd: task.workspacePath })
        ]);
        nextGitStatus = status;
        nextGitDiff = diff.diff ?? "";
      }
      if (!isCurrentRequest(requestedTaskId, generation)) return;
      setWorktreeDiff(nextWorktreeDiff);
      setGitStatus(nextGitStatus);
      setGitDiff(nextGitDiff);
      setChangesLoaded(true);
    } catch (err) {
      if (!isCurrentRequest(requestedTaskId, generation)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentRequest(requestedTaskId, generation)) setLoadingChanges(false);
    }
  }, [isCurrentRequest, peerOnline, request, task]);

  const loadJobOutput = async (jobId: string) => {
    const generation = historyGenerationRef.current;
    const requestedTaskId = taskId;
    try {
      const result = await request<JobOutputResult>("job.output", { jobId, offset: 0, maxBytes: MAX_JOB_OUTPUT_BYTES });
      if (!isCurrentRequest(requestedTaskId, generation)) return;
      setJobOutputs((previous) => ({ ...previous, [jobId]: result.content ?? "" }));
    } catch (err) {
      if (!isCurrentRequest(requestedTaskId, generation)) return;
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const canFollowUp = peerOnline && !busy && (!receipt || (receipt.canFollowUp && receipt.state === "returned"));
  const staleDraft = Boolean(prompt.trim() && draftAttemptId !== returnAttemptId);
  const submitting = useRef(false);
  const handleFollowUp = async () => {
    const text = prompt.trim();
    if (submitting.current || !task || !text || !canFollowUp || staleDraft) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      const attachmentIds = await ensureUploadedImages(images, uploadAttachment, (localId, attachment) => {
        setImages((current) => current.map((image) => image.localId === localId
          ? { ...image, uploadState: "uploaded", attachment, error: undefined }
          : image));
      });
      await followUp(task.id, text, followModelId ? { mode: "manual", modelId: followModelId } : undefined,
        attachmentIds, draftAttemptId);
      if (Platform.OS === "ios") {
        pinnedRef.current = true;
        setJumpVisible(false);
        scrollRef.current?.scrollToEnd({ animated: false });
      }
      setPrompt("");
      setImages([]);
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const handleResolve = async (approvalId: string, approved: boolean, feedback?: string) => {
    const isPlan = taskApprovals.some((approval) => approval.approvalId === approvalId && approval.actionType === "plan.review");
    if (!approved && isPlan && !feedback?.trim()) {
      setRejectingApproval(approvalId);
      setRejectFeedback("");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await resolveApproval(approvalId, approved, feedback);
      setRejectingApproval(null);
      setRejectFeedback("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmCancel = () => { if (task) setConfirmation("stop"); };
  const confirmWorktree = (action: "apply" | "discard") => { if (task) setConfirmation(action); };

  const performConfirmedAction = async () => {
    if (!task || busy || !confirmation) return;
    setBusy(true);
    setError(null);
    const action = confirmation;
    setConfirmation(null);
    try {
      if (action === "stop") await cancelTask(task.id);
      else {
        await request(action === "apply" ? "worktree.apply" : "worktree.discard", { taskId: task.id });
        await loadChanges();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmationTitle = confirmation === "stop" ? "停止任务" : confirmation === "apply" ? "应用工作树变更" : "丢弃工作树";
  const confirmationDetail = confirmation === "stop"
    ? "正在执行的步骤会被中断，排队中的追问会在停止后立即发送。"
    : confirmation === "apply"
      ? "将任务分支的变更应用到主工作区。"
      : "此操作不可撤销，建议先查看代码差异。";


  const openRename = () => {
    setTitleDraft(task?.title ?? "");
    setRenaming(true);
  };

  const pendingTaskApprovals = useMemo(
    () => (activeTask ? taskApprovals.filter((item) => !item.status || item.status === "pending") : []),
    [activeTask, taskApprovals]
  );

  if (!task) {
    return (
      <Screen bottomInset>
        <TopBar title="任务详情" onBack={goBack} />
        <EmptyState
          icon={ListChecks}
          title="任务不存在或尚未同步"
          subtitle="如果刚派发任务，请等待列表刷新；也可能它已被清理或属于另一台桌面设备。"
          actionLabel="返回任务列表"
          onAction={goBack}
        />
      </Screen>
    );
  }

  const ios = Platform.OS === "ios";
  const archive = async () => {
    setBusy(true);
    try {
      await archiveTask(task.id, !task.archivedAt);
      if (!task.archivedAt) menuExit.leave(goBack);
      else setManageOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setArchiving(false);
    }
  };
  const displayedTitle = task.title?.trim() || task.prompt;
  const metaTone = attention ? "amber" : taskStatusTone(task.status);
  const metaDotColor = metaTone === "neutral" ? theme.textTertiary : toneColors(theme, metaTone).fg;
  return (
    <Screen bottomInset>
      <TopBar
        title={displayedTitle}
        subtitle={ios ? [attention ?? taskStatusLabel(task.status), basename(task.workspacePath), `第 ${task.round} 轮`].join(" · ") : `第 ${task.round} 轮 · ${formatRelativeTime(task.updatedAt)}`}
        onBack={goBack}
        bordered
        right={
          <CircleButton icon={MoreHorizontal} label="更多操作" onPress={() => { if (ios) Keyboard.dismiss(); setManageOpen(true); }} />
        }
      />

      <KeyboardViewport style={styles.flex} bottomInset>
        <ScrollView
          ref={scrollRef}
          contentContainerStyle={[styles.content, ios && { paddingTop: 20, paddingHorizontal: 20 }]}
          style={styles.flex}
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : undefined}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          scrollEventThrottle={64}
          {...tailLayout}
          onContentSizeChange={() => {
            // Opening a process disclosure changes height without adding a message.
            const newEvents = lastSizedTimeline.current !== timeline;
            lastSizedTimeline.current = timeline;
            if (pinnedRef.current && !loadingOlder && (ios ? newEvents : activeTask)) {
              scrollRef.current?.scrollToEnd({ animated: false });
            }
          }}
        >
          {!peerOnline ? <Banner text="桌面端当前离线，显示已同步内容；上线后会自动刷新。" tone="amber" /> : null}
          {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}

          {!ios && <View style={[styles.metaHeader, { backgroundColor: theme.bgElevated, borderColor: theme.border }]}>
            <View style={styles.metaBar}>
              <StatusDot color={metaDotColor} pulse={activeTask} size={8} />
              <Text style={[styles.metaStatus, { color: metaDotColor }]} numberOfLines={1}>
                {attention ?? taskStatusLabel(task.status)} · {basename(task.workspacePath)}
              </Text>
              {task.branchName ? (
                <View style={[styles.branchChip, { backgroundColor: theme.bgSubtle }]}>
                  <GitBranch size={11} color={theme.textSecondary} strokeWidth={2} />
                  <Text style={[styles.branchText, { color: theme.textSecondary }]} numberOfLines={1}>
                    {task.branchName}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>}

          {hasMore ? (
            <Button
              label={loadingOlder ? "正在加载更早记录…" : "加载更早记录"}
              variant="ghost"
              size="sm"
              disabled={loadingOlder}
              onPress={() => void loadOlder()}
            />
          ) : null}
          {loadingHistory && timeline.items.length === 0 ? (
            <Text style={[styles.centerHint, { color: theme.textTertiary }]}>正在回放最近事件…</Text>
          ) : null}

          <TaskConversation
            initialPrompt={task.prompt}
            taskStatus={task.status}
            timeline={timeline}
            approvals={taskApprovals}
            busy={busy}
            taskTerminal={!activeTask}
            floatingApprovals
            onResolveApproval={(id, approved, feedback) => void handleResolve(id, approved, feedback)}
            onResolvePlan={(id, approved, feedback) => void handleResolve(id, approved, feedback)}
          />

          {receipt ? (
            <BotReviewCard key={JSON.stringify([active?.pairingId, task.id, receipt.attemptId])} receipt={receipt} busy={busy} />
          ) : null}

          {queue.length > 0 ? (
            <>
              <SectionLabel>{`待执行追问（${queue.length}）`}</SectionLabel>
              <FollowUpQueue
                items={queue}
                busy={busy}
                onUpdate={async (id, value) => {
                  try {
                    setQueue(await updateFollowUp(task.id, id, value));
                  } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                  }
                }}
                onDelete={async (id) => {
                  try {
                    setQueue(await deleteFollowUp(task.id, id));
                  } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                  }
                }}
                onPrioritize={async (id) => {
                  try {
                    setQueue(await prioritizeFollowUp(task.id, id));
                  } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                  }
                }}
              />
            </>
          ) : null}

          <PressableScale
            accessibilityLabel="查看文件变更"
            onPress={() => {
              if (ios) {
                Keyboard.dismiss();
                router.push({ pathname: "/changes/[id]", params: { id: task.id } });
                return;
              }
              setChangesOpen(true);
              if (!changesLoaded && !loadingChanges && peerOnline) void loadChanges();
            }}
            scaleTo={pressScale.subtle}
            style={[styles.changesCard, { backgroundColor: ios ? theme.bg : theme.bgSubtle, borderColor: theme.border },
              ios && { borderWidth: 0, borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 0, borderRadius: 0 }]}
          >
            <FileCode size={17} color={theme.textSecondary} strokeWidth={1.9} />
            <Text style={[styles.changesCardTitle, { color: theme.text }]}>
              文件变更
              {worktreeDiff
                ? ` (${worktreeDiff.changedFiles} 个文件)`
                : gitStatus?.files
                  ? ` (${gitStatus.files.length} 个文件)`
                  : ""}
            </Text>
            {!ios && <Text style={[styles.changesCardAction, { color: theme.textSecondary }]}>查看</Text>}
            <ChevronRight size={16} color={theme.textTertiary} strokeWidth={1.9} />
          </PressableScale>

          {jobs.length > 0 ? (
            <>
              <SectionLabel>后台命令</SectionLabel>
              {jobs.map((job) => (
                <View key={job.id} style={[styles.jobRow, { borderColor: theme.border, backgroundColor: theme.bgSubtle }]}>
                  <Text style={[styles.jobCommand, { color: theme.text }]} numberOfLines={3}>{job.command}</Text>
                  <View style={styles.metaRow}>
                    <Pill label={jobStatusLabel(job.status)} tone={job.status === "completed" ? "green" : job.status === "failed" ? "red" : "neutral"} />
                    <Button
                      label={jobOutputs[job.id] === undefined ? "查看输出" : "重新读取"}
                      size="sm"
                      variant="ghost"
                      onPress={() => void loadJobOutput(job.id)}
                    />
                  </View>
                  {jobOutputs[job.id] !== undefined ? (
                    <ScrollView horizontal style={[styles.output, { backgroundColor: theme.terminal }]}>
                      <Text style={[styles.outputText, { color: theme.terminalText }]}>{jobOutputs[job.id] || "（暂无输出）"}</Text>
                    </ScrollView>
                  ) : null}
                </View>
              ))}
            </>
          ) : null}

        </ScrollView>

        {Platform.OS === "ios" && jumpVisible && <PressableScale accessibilityLabel="回到最新进展"
          onPress={() => { pinnedRef.current = true; setJumpVisible(false); scrollRef.current?.scrollToEnd({ animated: false }); }}
          style={{ minHeight: 44, justifyContent: "center", alignItems: "center" }}>
          <Text style={[typeScale.footnote, { color: theme.textSecondary }]}>↓ 回到最新进展</Text>
        </PressableScale>}
        {staleDraft && canFollowUp ? <Banner text="任务轮次已变化。请核对最新进展，编辑补充要求后再发送。" tone="amber" /> : null}
        {pendingTaskApprovals.length > 0 ? (
          <FloatingApprovalDock
            approvals={pendingTaskApprovals}
            busy={busy}
            disabled={!peerOnline}
            onResolve={(id, approved, feedback) => void handleResolve(id, approved, feedback)}
          />
        ) : null}
        {(!ios || !receipt || (receipt.state === "returned" && receipt.canFollowUp)) && <PillComposer
          value={prompt}
          onChangeText={setPrompt}
          placeholder={receipt?.canFollowUp === false ? "电脑未开放远程下发任务" :
            receipt?.state === "pending" ? "退回结果后可补充要求" :
            receipt?.state === "accepted" ? "本轮已验收" :
            receipt?.state === "superseded" ? "本轮已过期" :
            receipt?.state === "returned" ? "补充要求，发送后继续处理…" :
            activeTask ? ios ? "输入追问，发送后排队" : "执行中：输入后按回车键排队，本轮结束后续跑（按钮为停止）" : "给电脑发指令…"}
          streaming={Boolean(activeTask)}
          onStop={confirmCancel}
          submitOnEnter={Boolean(activeTask)}
          disabled={!canFollowUp}
          canSend={canFollowUp && !staleDraft && Boolean(prompt.trim()) && !voice.listening}
          onSend={() => {
            if (voice.listening) voice.stop();
            void handleFollowUp();
          }}
          onPressPlus={() => { if (ios) Keyboard.dismiss(); setAttachOpen(true); }}
          onPressVoice={canFollowUp ? voice.toggle : undefined}
          voiceListening={voice.listening}
          voiceElapsedSec={voice.elapsedSec}
          voiceLevel={voice.level}
          onStopVoice={voice.stop}
          onCancelVoice={voice.cancel}
          topSlot={
            <View style={styles.composerOptions}>
              {images.length > 0 ? (
                <AttachmentPicker images={images} onChange={setImages} disabled={busy} onError={setError} />
              ) : null}
              <TaskModelPicker compact models={taskModels} value={followModelId} onChange={chooseFollowModel} title="本轮模型" />
            </View>
          }
        />}
      </KeyboardViewport>

      <Sheet art="files" visible={attachOpen} onClose={() => setAttachOpen(false)} title="添加附件">
        <ScrollView contentContainerStyle={styles.sheetContent}>
          <AttachmentPicker images={images} onChange={setImages} disabled={busy} onError={setError} />
        </ScrollView>
      </Sheet>

      <Sheet art={renaming ? "edit" : "folder"} centered={archiving} dismissible={!busy} visible={manageOpen} onDismiss={menuExit.onDismiss} onClose={() => { setManageOpen(false); setRenaming(false); setArchiving(false); }} title={archiving ? "归档任务？" : renaming ? "重命名任务" : "任务管理"} onBack={archiving ? () => setArchiving(false) : renaming ? () => setRenaming(false) : undefined}>
        <ScrollView contentContainerStyle={styles.sheetContent} keyboardShouldPersistTaps="handled">
          {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
          {archiving ? <>
            <Text style={[typeScale.body, { color: theme.textSecondary }]}>归档后可以在已归档任务中找到「{displayedTitle}」。</Text>
            <Button label="归档任务" onPress={() => void archive()} loading={busy} />
            <Button label="取消" variant="ghost" disabled={busy} onPress={() => setArchiving(false)} />
          </> : <>
          <Text style={[typeScale.callout, { color: theme.textSecondary }]} numberOfLines={2}>{displayedTitle}</Text>
          {ios && !renaming && <>
            <Text selectable style={[typeScale.footnote, { color: theme.textSecondary }]}>
              {[task.workspacePath, task.branchName, formatRelativeTime(task.updatedAt)].filter(Boolean).join(" · ")}
            </Text>
            <TaskModelPicker models={taskModels} value={followModelId} onChange={chooseFollowModel} title="本轮模型" />
          </>}
          {!renaming && <ListRow
            title="刷新执行记录"
            icon={RefreshCw}
            chevron
            disabled={!peerOnline || loadingHistory}
            onPress={() => {
              setManageOpen(false);
              void loadRecent().then(loadJobs);
            }}
          />}
          {taskControl ? (
            renaming ? (
              <View style={styles.renameSection}>
                <Field value={titleDraft} onChangeText={setTitleDraft} label="任务标题" maxLength={80} autoFocus />
                <View style={styles.metaRow}>
                  <Button label="取消" variant="ghost" onPress={() => setRenaming(false)} />
                  <Button
                    label="保存标题"
                    disabled={busy}
                    onPress={async () => {
                      setBusy(true);
                      try {
                        await renameTask(task.id, titleDraft.trim() || null);
                        setRenaming(false);
                      } catch (err) {
                        setError(err instanceof Error ? err.message : String(err));
                      } finally {
                        setBusy(false);
                      }
                    }}
                  />
                </View>
              </View>
            ) : (
              <ListRow title="重命名任务" icon={Pencil} chevron onPress={openRename} />
            )
          ) : null}

          {taskControl && !renaming ? (
            <View style={styles.settingRow}>
              <View style={styles.flex}>
                <Text style={[styles.settingTitle, { color: theme.text }]}>后续轮次先批准计划</Text>
                <Text style={[styles.settingHint, { color: theme.textTertiary }]}>对下一轮生效；当前正在执行的轮次不会被暂停。</Text>
              </View>
              <Toggle
                accessibilityLabel="后续轮次先批准计划"
                value={Boolean(task.requirePlanApproval)}
                disabled={busy || activeTask}
                onValueChange={(required) => {
                  void (async () => {
                    setBusy(true);
                    try {
                      await setPlanApproval(task.id, required);
                    } catch (err) {
                      setError(err instanceof Error ? err.message : String(err));
                    } finally {
                      setBusy(false);
                    }
                  })();
                }}
              />
            </View>
          ) : null}

          {canUseComputer && !renaming ? (
            <ListRow title="打开电脑屏幕" icon={Monitor} chevron onPress={() => menuExit.leave(() => router.push("/computer"))} />
          ) : null}
          {!renaming && <ListRow title="终端镜像" icon={Terminal} chevron onPress={() => menuExit.leave(() => router.push("/terminals"))} />}

          {!activeTask && !renaming ? (
            <ListRow
              title={task.archivedAt ? "恢复任务" : "归档任务"}
              icon={task.archivedAt ? ArchiveRestore : Archive}
              chevron
              disabled={busy || !peerOnline}
              onPress={() => ios && !task.archivedAt ? setArchiving(true) : void archive()}
            />
          ) : (
            <Text style={[styles.settingHint, { color: theme.textTertiary }]}>任务结束后才能归档；运行中可先停止任务。</Text>
          )}
          </>}
        </ScrollView>
      </Sheet>

      <Sheet art={confirmation === "discard" ? "warning" : confirmation === "apply" ? "review" : "files"} centered={confirmation === "discard" || confirmation === "apply"} dismissible={!busy}
        onBack={confirmation === "apply" || confirmation === "discard" ? () => setConfirmation(null) : undefined}
        visible={changesOpen}
        onClose={() => { setChangesOpen(false); setConfirmation(null); }}
        title={confirmation === "apply" || confirmation === "discard" ? confirmationTitle : "文件变更"}
      >
        {confirmation === "apply" || confirmation === "discard" ? (
          <ScrollView contentContainerStyle={styles.sheetContent}>
            <Text style={{ ...typeScale.body, color: theme.textSecondary }}>{confirmationDetail}</Text>
            <Button label={confirmation === "apply" ? "应用变更" : "丢弃工作树"} variant={confirmation === "apply" ? "primary" : "danger"} disabled={busy || !peerOnline} onPress={() => void performConfirmedAction()} />
            <Button label="取消" variant="ghost" disabled={busy} onPress={() => setConfirmation(null)} />
          </ScrollView>
        ) : (
          <ScrollView contentContainerStyle={styles.sheetContent} keyboardShouldPersistTaps="handled">
            {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
            {!changesLoaded ? (
              <Button
                label={loadingChanges ? "正在读取…" : "查看文件变更"}
                variant="secondary"
                onPress={() => void loadChanges()}
                disabled={!peerOnline || loadingChanges}
              />
            ) : task.isolation === "worktree" ? (
              <View style={styles.changesBlock}>
                <Text style={[styles.metaText, { color: theme.textSecondary }]}>
                  {worktreeDiff ? `${worktreeDiff.branch} · ${worktreeDiff.changedFiles} 个文件` : "没有可展示的工作树变更"}
                </Text>
                {worktreeDiff?.diffStat ? <Text style={[styles.diffStat, { color: theme.textTertiary }]}>{worktreeDiff.diffStat}</Text> : null}
                {worktreeDiff ? <DiffView diff={worktreeDiff.diff} /> : null}
                {task.worktreeState === "active" && !activeTask ? (
                  <View style={styles.metaRow}>
                    <Button label="应用到工作区" size="sm" variant="success" disabled={busy} onPress={() => confirmWorktree("apply")} />
                    <Button label="丢弃" size="sm" variant="danger" icon={Trash2} disabled={busy} onPress={() => confirmWorktree("discard")} />
                  </View>
                ) : null}
              </View>
            ) : (
              <View style={styles.changesBlock}>
                <Text style={[styles.metaText, { color: theme.textSecondary }]}>
                  {gitStatus?.branch ? `分支 ${gitStatus.branch}` : "工作区"}
                  {gitStatus?.files ? ` · ${gitStatus.files.length} 个文件有改动` : ""}
                </Text>
                <DiffView diff={gitDiff} />
              </View>
            )}

            {changesLoaded ? <Button label="刷新文件变更" variant="ghost" disabled={!peerOnline || loadingChanges} onPress={() => void loadChanges()} /> : null}
          </ScrollView>
        )}
      </Sheet>

      <Sheet art="warning" centered dismissible={!busy} visible={confirmation === "stop"} onClose={() => setConfirmation(null)} title={confirmationTitle}>
        <ScrollView contentContainerStyle={styles.sheetContent}>
          <Text style={{ ...typeScale.body, color: theme.textSecondary }}>{confirmationDetail}</Text>
          <Button
            label="停止任务"
            variant="danger"
            disabled={busy || !peerOnline}
            onPress={() => void performConfirmedAction()}
          />
          <Button label="取消" variant="ghost" disabled={busy} onPress={() => setConfirmation(null)} />
        </ScrollView>
      </Sheet>

      <Sheet art="edit" dismissible={!busy} visible={Boolean(rejectingApproval)} onClose={() => setRejectingApproval(null)} title="拒绝并反馈">
        <ScrollView contentContainerStyle={styles.sheetContent} keyboardShouldPersistTaps="handled">
          {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
          <Text style={[styles.settingHint, { color: theme.textSecondary }]}>意见会随审批结果写入任务，并在下次续跑时交给模型。</Text>
          <Field
            value={rejectFeedback}
            onChangeText={setRejectFeedback}
            placeholder="说明拒绝原因和希望如何调整（必填）"
            multiline
            maxLength={2000}
            autoFocus
          />
          <Button
            label="确认拒绝"
            variant="danger"
            disabled={!rejectFeedback.trim() || busy}
            onPress={() => rejectingApproval && void handleResolve(rejectingApproval, false, rejectFeedback)}
          />
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: spacing.l, paddingTop: spacing.xs, paddingBottom: spacing.xl, gap: spacing.m },
  metaHeader: { borderRadius: radius.l, paddingHorizontal: spacing.m, paddingVertical: spacing.m, borderWidth: 1, gap: 2 },
  composerOptions: { gap: spacing.s },
  metaBar: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "nowrap" },
  metaStatus: { ...typeScale.callout, fontWeight: "600", flexShrink: 1 },
  branchChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.xs,
    maxWidth: "64%"
  },
  branchText: { fontFamily: monoFont, fontSize: 11, fontWeight: "500" },
  changesCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s + 2,
    minHeight: 48,
    paddingHorizontal: spacing.m + 2,
    paddingVertical: spacing.s + 2,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth
  },
  changesCardTitle: { ...typeScale.callout, fontWeight: "500", flex: 1 },
  changesCardAction: { ...typeScale.footnote, fontWeight: "500" },
  centerHint: { ...typeScale.footnote, textAlign: "center", paddingVertical: spacing.l },
  changesBlock: { gap: spacing.s },
  metaRow: { flexDirection: "row", alignItems: "center", gap: spacing.s, flexWrap: "wrap" },
  metaText: { ...typeScale.caption, fontWeight: "400" },
  diffStat: { fontFamily: monoFont, fontSize: 11 },
  jobRow: { borderRadius: radius.m, borderWidth: StyleSheet.hairlineWidth, padding: spacing.m, gap: spacing.s },
  jobCommand: { fontFamily: monoFont, fontSize: 12, lineHeight: 17 },
  output: { borderRadius: radius.m, paddingHorizontal: spacing.m, paddingVertical: spacing.s, maxHeight: 200 },
  outputText: { fontFamily: monoFont, fontSize: 11.5, lineHeight: 17 },
  sheetContent: { paddingHorizontal: spacing.l, gap: spacing.m, paddingBottom: spacing.l },
  renameSection: { gap: spacing.s },
  settingRow: { flexDirection: "row", alignItems: "center", gap: spacing.m, paddingVertical: spacing.s },
  settingTitle: { ...typeScale.footnote, fontWeight: "600" },
  settingHint: { ...typeScale.caption, fontWeight: "400", lineHeight: 18, marginTop: 3 }
});
