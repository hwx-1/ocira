import { useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  Check,
  ChevronDown,
  Folder,
  Laptop,
  ListChecks,
  Lock,
  PlugZap,
  QrCode,
  RefreshCw,
  Send,
  ShieldCheck
} from "lucide-react-native";
import { ApprovalCard } from "@/components/ApprovalCard";
import { TaskRow } from "@/components/TaskRow";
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
  Pill,
  PressableScale,
  Screen,
  SectionTitle,
  Segmented,
  Sheet,
  StatusDot
} from "@/components/ui";
import { basename, isTaskActive } from "@/lib/format";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "@/theme/tokens";

type TaskFilter = "all" | "running" | "done" | "archived";

const FILTER_OPTIONS: Array<{ value: TaskFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "running", label: "进行中" },
  { value: "done", label: "已结束" },
  { value: "archived", label: "已归档" }
];

export default function TasksScreen() {
  const router = useRouter();
  const { theme } = useTheme();
  const {
    pairings,
    active,
    state,
    peerOnline,
    error,
    protocol,
    resyncedAt,
    tasks,
    archivedTasks,
    approvals,
    projects,
    connect,
    disconnect,
    refresh,
    startTask,
    resolveApproval,
    clearError
  } = useRemote();

  const [filter, setFilter] = useState<TaskFilter>("all");
  const [prompt, setPrompt] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [isolation, setIsolation] = useState<"local" | "worktree">("local");
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [resyncHint, setResyncHint] = useState(false);

  useEffect(() => {
    if (!resyncedAt) return;
    setResyncHint(true);
    const timer = setTimeout(() => setResyncHint(false), 4000);
    return () => clearTimeout(timer);
  }, [resyncedAt]);

  /** 握手被拒 / 版本不兼容：给出明确的处置建议而不是只抛原始错误 */
  const incompatibleHint = (() => {
    if (state !== "failed" || !error) return null;
    if (error.includes("client-too-old")) return "桌面端要求更高的协议版本，请升级移动端后重新配对";
    if (error.includes("server-too-old")) return "桌面端协议版本过低，请升级桌面端后重新配对";
    if (error.includes("legacy-disabled")) return "桌面端已锁定端到端加密 v2，请重新配对";
    if (error.includes("pin-mismatch") || error.includes("bad-transcript")) return "端到端握手校验失败，请重新配对桌面端";
    return null;
  })();

  useEffect(() => {
    if (!workspace && projects.length > 0) setWorkspace(projects[0].path);
  }, [projects, workspace]);

  const visibleTasks = useMemo(() => {
    if (filter === "archived") return archivedTasks;
    if (filter === "running") return tasks.filter((task) => isTaskActive(task.status));
    if (filter === "done") return tasks.filter((task) => !isTaskActive(task.status));
    return tasks;
  }, [archivedTasks, filter, tasks]);

  const otherPairings = useMemo(
    () => pairings.filter((pairing) => pairing.pairingId !== active?.pairingId),
    [active, pairings]
  );

  const handleDispatch = async () => {
    const text = prompt.trim();
    if (!text) return;
    if (!workspace) {
      setLocalError("请先选择工作区");
      return;
    }
    setBusy(true);
    setLocalError(null);
    try {
      await startTask({ prompt: text, workspace, isolation });
      setPrompt("");
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResolve = async (approvalId: string, approved: boolean) => {
    setBusy(true);
    setLocalError(null);
    try {
      await resolveApproval(approvalId, approved);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    await refresh();
    setRefreshing(false);
  };

  const connectionLabel =
    state === "connecting"
      ? "连接中"
      : state === "handshaking"
        ? "握手中"
        : state === "reconnecting"
          ? "重连中"
          : peerOnline
            ? "在线"
            : "桌面端离线";

  const connectionTone = peerOnline ? "green" : state === "connecting" || state === "handshaking" || state === "reconnecting" ? "amber" : "neutral";
  const statusColor = peerOnline ? theme.green : connectionTone === "amber" ? theme.amber : theme.textTertiary;

  return (
    <Screen>
      <Header
        title="任务"
        subtitle={active ? `${active.hostName} · ${connectionLabel}` : "远程操作桌面端"}
        right={
          active ? (
            <IconButton icon={RefreshCw} label="刷新" onPress={() => void handleRefresh()} disabled={refreshing} variant="soft" />
          ) : null
        }
      />

      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} tintColor={theme.textTertiary} />
        }
      >
        {error ? <Banner text={error} tone="red" onDismiss={clearError} /> : null}
        {incompatibleHint ? <Banner text={incompatibleHint} tone="amber" /> : null}
        {localError ? <Banner text={localError} tone="red" onDismiss={() => setLocalError(null)} /> : null}

        {!active ? (
          <>
            <Appear>
              <Card variant="plain" style={styles.heroCard}>
                <IconTile icon={Laptop} tone="blue" size={44} />
                <View style={styles.heroText}>
                  <Text style={[styles.heroTitle, { color: theme.text }]}>连接桌面端</Text>
                  <Text style={[styles.hint, { color: theme.textSecondary }]}>
                    在桌面端「设置 → 连接 → 远程操作」生成配对码，用手机相机扫二维码，或把配对链接粘贴进来。配对需要与桌面端相同的云账号。
                  </Text>
                </View>
                <Button label="扫码或粘贴配对链接" size="lg" icon={QrCode} onPress={() => router.push("/pair")} />
              </Card>
            </Appear>

            {pairings.length > 0 ? (
              <Appear delay={80}>
                <Card padded={false}>
                  <View style={styles.cardHeaderPad}>
                    <SectionTitle>已配对设备</SectionTitle>
                  </View>
                  {pairings.map((pairing, index) => (
                    <View
                      key={pairing.pairingId}
                      style={[
                        styles.pairingRow,
                        { borderTopColor: theme.border, borderTopWidth: index === 0 ? 0 : StyleSheet.hairlineWidth }
                      ]}
                    >
                      <IconTile icon={Laptop} size={36} />
                      <View style={styles.flex}>
                        <Text style={[styles.pairingName, { color: theme.text }]} numberOfLines={1}>
                          {pairing.hostName}
                        </Text>
                        <Text style={[styles.pairingMeta, { color: theme.textTertiary }]} numberOfLines={1}>
                          {pairing.platform}
                        </Text>
                      </View>
                      {pairing.v === 2 && pairing.hostPublicKeyB64 ? null : <Pill label="旧版配对" tone="amber" />}
                      <Button label="连接" size="sm" variant="secondary" onPress={() => connect(pairing)} />
                    </View>
                  ))}
                </Card>
              </Appear>
            ) : (
              <EmptyState
                icon={PlugZap}
                title="还没有配对设备"
                subtitle="配对后即可在手机上发起任务、查看进度、处理审批与追加指令。"
              />
            )}
          </>
        ) : (
          <>
            <Appear>
              <Card variant="plain">
                <View style={styles.hostRow}>
                  <IconTile icon={Laptop} tone={peerOnline ? "green" : "neutral"} size={40} />
                  <View style={styles.flex}>
                    <Text style={[styles.pairingName, { color: theme.text }]} numberOfLines={1}>
                      {active.hostName}
                    </Text>
                    <View style={styles.hostMeta}>
                      <StatusDot color={statusColor} pulse={peerOnline} size={6} />
                      <Text style={[styles.pairingMeta, { color: theme.textTertiary }]} numberOfLines={1}>
                        {active.platform} · {connectionLabel}
                      </Text>
                    </View>
                  </View>
                  <Button label="断开" size="sm" variant="ghost" onPress={disconnect} />
                </View>

                <View style={styles.securityRow}>
                  <Lock size={13} color={theme.textTertiary} strokeWidth={2} />
                  <Pill label={protocol === 2 ? "端到端加密 v2" : "端到端加密 v1"} tone={protocol === 2 ? "green" : "amber"} />
                  {protocol === 1 ? (
                    <Text style={[styles.pairingMeta, { color: theme.textTertiary }]}>
                      旧版静态密钥配对，重新配对即可升级
                    </Text>
                  ) : null}
                </View>

                {otherPairings.length > 0 ? (
                  <View style={styles.switchRow}>
                    {otherPairings.map((pairing) => (
                      <Button
                        key={pairing.pairingId}
                        label={`切换到 ${pairing.hostName}`}
                        size="sm"
                        variant="secondary"
                        onPress={() => connect(pairing)}
                      />
                    ))}
                  </View>
                ) : null}
              </Card>
            </Appear>

            {peerOnline ? (
              <Appear delay={60}>
                <Card>
                  <SectionTitle icon={Send}>发起任务</SectionTitle>
                  <PressableScale
                    accessibilityLabel="选择工作区"
                    onPress={() => setProjectPickerOpen(true)}
                    style={(pressed) => [
                      styles.workspaceButton,
                      { backgroundColor: pressed ? theme.bgHover : theme.bg, borderColor: theme.borderStrong }
                    ]}
                  >
                    <Folder size={16} color={theme.textSecondary} strokeWidth={2} />
                    <Text
                      style={[styles.workspaceText, { color: workspace ? theme.text : theme.textTertiary }]}
                      numberOfLines={1}
                    >
                      {workspace ? basename(workspace) : "选择工作区"}
                    </Text>
                    <ChevronDown size={16} color={theme.textSecondary} strokeWidth={2} />
                  </PressableScale>
                  <Segmented
                    options={[
                      { value: "local", label: "项目目录执行" },
                      { value: "worktree", label: "工作树隔离" }
                    ]}
                    value={isolation}
                    onChange={setIsolation}
                  />
                  <Field
                    value={prompt}
                    onChangeText={setPrompt}
                    placeholder="给桌面端下发一条指令"
                    multiline
                    maxLength={4000}
                  />
                  <Button
                    label="派发"
                    size="lg"
                    icon={Send}
                    onPress={() => void handleDispatch()}
                    loading={busy}
                    disabled={!prompt.trim()}
                  />
                </Card>
              </Appear>
            ) : (
              <Banner text="桌面端当前离线，任务列表保留上次同步的内容。" tone="amber" />
            )}

            {approvals.length > 0 ? (
              <Appear delay={120}>
                <Card style={[styles.approvalCard, { borderColor: theme.amberBorder, backgroundColor: theme.amberBg }]}>
                  <View style={styles.sectionTitleInline}>
                    <ShieldCheck size={15} color={theme.amber} strokeWidth={2} />
                    <Text style={[styles.sectionTitleText, { color: theme.amber }]}>待审批</Text>
                    <View style={styles.flex} />
                    <Pill label={`${approvals.length} 项待处理`} tone="amber" dot />
                  </View>
                  {approvals.map((approval) => (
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

            <View style={styles.listHeader}>
              <Segmented options={FILTER_OPTIONS} value={filter} onChange={setFilter} />
              {resyncHint ? <Pill label="列表已重新同步" tone="blue" /> : null}
            </View>

            {visibleTasks.length === 0 ? (
              <EmptyState
                icon={ListChecks}
                title={filter === "archived" ? "没有归档任务" : "还没有任务"}
                subtitle={peerOnline ? "在上方输入指令即可让桌面端开始工作。" : "桌面端上线后会自动同步任务。"}
              />
            ) : (
              <View style={styles.taskList}>
                {visibleTasks.map((task) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    onPress={() => router.push({ pathname: "/task/[id]", params: { id: task.id } })}
                  />
                ))}
              </View>
            )}
          </>
        )}
      </ScrollView>

      <Sheet visible={projectPickerOpen} onClose={() => setProjectPickerOpen(false)} title="选择工作区">
        <ScrollView contentContainerStyle={styles.modalList}>
          {projects.map((project) => {
            const selected = project.path === workspace;
            return (
              <PressableScale
                key={project.path}
                accessibilityLabel={project.name}
                onPress={() => {
                  setWorkspace(project.path);
                  setProjectPickerOpen(false);
                }}
                scaleTo={pressScale.subtle}
                style={(pressed) => [
                  styles.projectRow,
                  {
                    backgroundColor: selected ? theme.accentSoft : pressed ? theme.bgHover : "transparent",
                    borderColor: selected ? theme.borderStrong : theme.border
                  }
                ]}
              >
                <IconTile icon={Folder} tone={selected ? "blue" : "neutral"} size={34} />
                <View style={styles.flex}>
                  <Text style={[styles.projectName, { color: theme.text }]} numberOfLines={1}>
                    {project.name}
                  </Text>
                  <Text style={[styles.projectPath, { color: theme.textTertiary }]} numberOfLines={1}>
                    {project.path}
                  </Text>
                </View>
                {selected ? <Check size={18} color={theme.text} strokeWidth={2.4} /> : null}
              </PressableScale>
            );
          })}
          {projects.length === 0 ? (
            <Text style={[styles.modalEmpty, { color: theme.textTertiary }]}>桌面端还没有登记项目目录</Text>
          ) : null}
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: spacing.l, paddingBottom: spacing.xxl, gap: spacing.m },
  hint: { ...typeScale.footnote, lineHeight: 20 },
  heroCard: { gap: spacing.m },
  heroText: { gap: spacing.xs },
  heroTitle: { ...typeScale.title },
  cardHeaderPad: { paddingHorizontal: spacing.l, paddingTop: spacing.l, paddingBottom: spacing.xs },
  pairingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    paddingHorizontal: spacing.l,
    paddingVertical: spacing.m
  },
  pairingName: { ...typeScale.body, fontWeight: "600" },
  pairingMeta: { ...typeScale.caption, fontWeight: "400" },
  hostRow: { flexDirection: "row", alignItems: "center", gap: spacing.m },
  hostMeta: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 3 },
  securityRow: { flexDirection: "row", alignItems: "center", gap: spacing.s, flexWrap: "wrap" },
  switchRow: { flexDirection: "row", flexWrap: "wrap", gap: spacing.s },
  workspaceButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    height: 46,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m
  },
  workspaceText: { flex: 1, fontSize: 15 },
  approvalCard: { gap: spacing.m },
  sectionTitleInline: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
  sectionTitleText: { ...typeScale.footnote, fontWeight: "700" },
  listHeader: { marginTop: spacing.xs, gap: spacing.s },
  taskList: { gap: spacing.s },
  modalList: { paddingHorizontal: spacing.l, paddingVertical: spacing.s, gap: spacing.s },
  projectRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m
  },
  projectName: { ...typeScale.body, fontWeight: "600" },
  projectPath: { ...typeScale.caption, fontWeight: "400", marginTop: 2 },
  modalEmpty: { ...typeScale.footnote, textAlign: "center", paddingVertical: spacing.xl }
});
