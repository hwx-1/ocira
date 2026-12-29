import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from "react-native";
import { Check, FileCheck2, GitMerge, MonitorOff, RefreshCw, Trash2 } from "lucide-react-native";
import { CircleButton, TopBar } from "@/components/ChatChrome";
import { Appear, Banner, Button, EmptyState, Screen, Sheet } from "@/components/ui";
import { isTaskActive } from "@/lib/format";
import type { TaskSummary } from "@/lib/types";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { ChangeList } from "@/tasks/ChangeList";
import { deliverReview, loadReview, readFilePatch, type Review, type ReviewFile, type WorktreeAction } from "@/tasks/change-review";

export default function ChangesScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ id: string }>();
  const { active, tasks, archivedTasks } = useRemote();
  const task = tasks.find(item => item.id === params.id) ?? archivedTasks.find(item => item.id === params.id);
  const back = () => router.canGoBack() ? router.back() : router.replace("/(tabs)/tasks");
  if (!task) return <Screen bottomInset>
    <TopBar title="文件变更" onBack={back} />
    <EmptyState icon={FileCheck2} title="任务不存在或尚未同步" actionLabel="返回" onAction={back} />
  </Screen>;
  // Dropping the old review also drops pending confirmations and late replies from the previous device or round.
  return <ReviewPage key={JSON.stringify([active?.pairingId, task.id, task.round, task.worktreePath, task.workspacePath])}
    task={task} back={back} />;
}

function ReviewPage({ task, back }: { task: TaskSummary; back: () => void }) {
  const { theme } = useTheme();
  const { request, peerOnline } = useRemote();
  const { id, workspacePath, isolation } = task;
  const running = isTaskActive(task.status);
  const [review, setReview] = useState<Review & { version: number }>();
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [confirmation, setConfirmation] = useState<WorktreeAction>();
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [done, setDone] = useState<{ action: WorktreeAction; message: string }>();
  const state = task.worktreeState === "discarded" || task.worktreeState === "applied" ? task.worktreeState
    : review?.state ?? task.worktreeState;
  const discarded = done?.action === "discard" || state === "discarded";
  const canEdit = isolation === "worktree" && task.worktreeState === "active" && state === "active" && !!review && !running && !done;
  const enabled = canEdit && !busy && peerOnline && !loading && !loadError;
  const refresh = () => setRevision(value => value + 1);

  useEffect(() => {
    if (!peerOnline || discarded || done) {
      setLoading(false);
      return;
    }
    let current = true;
    setLoading(true);
    setLoadError("");
    setActionError("");
    loadReview(request, { id, workspacePath, isolation }).then(
      // Invalidate all per-file reads together, only once we have the replacement list.
      data => { if (current) setReview(previous => ({ ...data, version: (previous?.version ?? 0) + 1 })); },
      error => { if (current) setLoadError(error instanceof Error ? error.message : String(error)); }
    ).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [id, workspacePath, isolation, request, peerOnline, discarded, done, running, revision]);

  const read = useCallback((file: ReviewFile) => readFilePatch(request, { id, workspacePath, isolation }, file),
    [request, id, workspacePath, isolation]);

  useEffect(() => { if (!enabled) setConfirmation(undefined); }, [enabled]);

  async function confirm() {
    if (!enabled || !confirmation || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setActionError("");
    const action = confirmation;
    setConfirmation(undefined);
    try {
      const message = await deliverReview(request, id, action);
      setDone({ action, message });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const branch = review?.branch || task.branchName || "工作区";
  const count = review?.files.length ?? 0;
  const apply = confirmation === "apply";
  const finished = discarded || !!done || state === "applied";
  const result = done?.message || (discarded ? "工作树已丢弃" : "变更已应用到工作区");
  const warning = !peerOnline && review && !finished ? "电脑已离线，当前显示上次读取的内容。"
    : (review && loadError) || actionError;
  return <Screen bottomInset>
    <TopBar title="文件变更" subtitle={branch} onBack={back} right={!finished && (loading
      ? <ActivityIndicator style={styles.indicator} color={theme.textSecondary} />
      : <CircleButton icon={RefreshCw} label="刷新文件变更" disabled={busy || !peerOnline} onPress={refresh} />)} />
    {warning ? <View style={styles.banner}>
      <Banner text={warning} onDismiss={warning === actionError ? () => setActionError("") : undefined} />
    </View> : null}
    {review && count > 0 && !discarded ? <ChangeList key={review.version} review={review} read={read} />
      : <ScrollView contentContainerStyle={styles.center}>
        {finished ? <EmptyState icon={discarded ? Trash2 : FileCheck2}
          title={discarded ? "工作树已丢弃" : "变更已应用到工作区"}
          subtitle={!discarded && done ? done.message : undefined} actionLabel="返回任务" onAction={back} />
          : !peerOnline ? <EmptyState icon={MonitorOff} title="电脑已离线" subtitle="重新连接后将自动读取文件变更。" />
          : loadError ? <EmptyState icon={RefreshCw} title="无法读取文件变更" subtitle={loadError} actionLabel="重试" onAction={refresh} />
          : loading ? <Text style={{ color: theme.textSecondary }}>正在读取文件变更…</Text>
          : <EmptyState icon={FileCheck2} title={review?.truncated ? "未能读取完整变更" : "暂无文件变更"}
              subtitle={review?.truncated ? "请在电脑上查看文件详情。" : running ? "任务执行中，可稍后刷新查看。" : undefined} />}
      </ScrollView>}

    {finished && !discarded && count > 0 ? <Appear style={[styles.footer, { borderColor: theme.border }]}>
      <Check size={19} color={theme.text} />
      <Text accessibilityLiveRegion="polite" style={[styles.message, { flex: 1, color: theme.text }]}>{result}</Text>
    </Appear> : canEdit ? <View style={[styles.footer, { borderColor: theme.border }]}>
      {busy ? <ActivityIndicator color={theme.textSecondary} style={styles.flex} /> : <>
        <Button label={count ? "丢弃" : "丢弃工作树"} icon={Trash2} variant="ghost" disabled={!enabled} onPress={() => setConfirmation("discard")} />
        {count > 0 && <View style={styles.flex}>
          <Button label="应用到工作区" icon={GitMerge} disabled={!enabled} onPress={() => setConfirmation("apply")} />
        </View>}
      </>}
    </View> : null}

    <Sheet centered art={apply ? "review" : "warning"} title={apply ? "应用全部变更？" : "丢弃工作树？"}
      visible={!!confirmation && !!enabled} onClose={() => setConfirmation(undefined)}>
      <ScrollView contentContainerStyle={styles.dialog}>
        <Text style={[styles.message, { color: theme.textSecondary }]}>
          {apply ? "将分支 " + branch + " 的全部改动应用到主工作区" + (review?.truncated ? "，包括未列出的文件。" : "，共涉及 " + count + " 个文件。")
            : "将删除工作树和分支 " + branch + "，其中的所有改动将一起丢弃。此操作无法撤销。"}
        </Text>
        <Button label={apply ? "应用全部变更" : "丢弃工作树"} variant={apply ? "primary" : "danger"}
          disabled={!enabled} onPress={() => void confirm()} />
        <Button label="取消" variant="ghost" onPress={() => setConfirmation(undefined)} />
      </ScrollView>
    </Sheet>
  </Screen>;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { flexGrow: 1, alignItems: "center", justifyContent: "center" },
  indicator: { width: 44, height: 44 },
  banner: { paddingHorizontal: 16, paddingTop: 8 },
  footer: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 12, paddingHorizontal: 18,
    paddingTop: 12, paddingBottom: 8, borderTopWidth: StyleSheet.hairlineWidth, minHeight: 68 },
  message: { fontSize: 15, lineHeight: 22 },
  dialog: { paddingHorizontal: 21, paddingBottom: 12, gap: 10 }
});
