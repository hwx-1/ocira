import { TaskToolbar } from "@/tasks/TaskToolbar";
import { useSheetExit } from "@/navigation/useSheetExit";
import { taskSearch } from "@/lib/mobile-search";
import * as Haptics from "expo-haptics";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, RefreshControl, Keyboard, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  Laptop,
  ListChecks,
  PlugZap,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  ShieldCheck
} from "lucide-react-native";
import { ApprovalSheet } from "@/tasks/ApprovalSheet";
import { ConnectionArt } from "@/components/OciraArt";
import { ArchiveBox, Scan } from "@/components/OciraIcons";
import { CircleButton, FilterChips, ListRow, PageHeader, SectionLabel } from "@/components/ChatChrome";
import { NewTaskSheet } from "@/tasks/NewTaskSheet";
import { ProjectTaskGroups } from "@/tasks/ProjectTaskGroups";
import { TaskRow } from "@/tasks/TaskRow";
import { Appear, Banner, Button, EmptyState, Pill, PressableScale, Screen, Segmented, Sheet, StatusDot } from "@/components/ui";
import { currentBotReview } from "@/tasks/bot-review";
import { isTaskActive } from "@/lib/format";
import { useHistoryPages } from "@/network/history-pages";
import { groupProjectTasks, matchesTaskFilter, taskProjectPath, type TaskFilter } from "@/tasks/task-project-groups";
import type { CloudTaskSummary } from "@/lib/types";
import { useDrawer } from "@/state/drawer";
import { useRemote } from "@/state/remote";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, radius, shadow, spacing, typeScale } from "@/theme/tokens";

const cloudTaskKey = (task: CloudTaskSummary) => JSON.stringify([task.deviceId, task.id]);

const FILTER_OPTIONS: Array<{ value: TaskFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "running", label: "进行中" },
  { value: "review", label: "待验收" },
  { value: "done", label: "已结束" },
  { value: "archived", label: "已归档" }
];

const ios = Platform.OS === "ios";

type TaskScope = "live" | "cloud";

export default function TasksScreen() {
  const { session, api } = useSession();
  // CloudApi survives re-authentication. Never paint the previous account's history, even for one frame.
  return session ? <TasksView key={JSON.stringify([api.getServerUrl(), session.user.id])} /> : null;
}

function TasksView() {
  const router = useRouter();
  const { approvalId } = useLocalSearchParams<{ approvalId?: string }>();
  const { theme } = useTheme();
  const { openDrawer } = useDrawer();
  const { api } = useSession();
  const {
    pairings,
    pairingWarning,
    retryPairings,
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
    clearError
  } = useRemote();

  // Until the user chooses a source, show available history on unpaired phones.
  const [chosenScope, setScope] = useState<TaskScope | null>(null);
  const scope = chosenScope ?? (active || pairings.length || pairingWarning || approvalId ? "live" : "cloud");
  const [query, setQuery] = useState("");
  const keyword = query.trim();
  const matches = useMemo(() => taskSearch(keyword), [keyword]);
  const [filter, setFilter] = useState<TaskFilter>("all");
  const [expandedProjects, setExpandedProjects] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const toggleProject = useCallback((key: string, next: boolean) => {
    setExpandedProjects((current) => new Map(current).set(key, next));
  }, []);
  // A search must also find items in manually collapsed projects.
  const [searchFolds, setSearchFolds] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [resyncHint, setResyncHint] = useState(false);

  const [cloudArchived, setCloudArchived] = useState(false);
  useEffect(() => { if (ios) setSearchFolds(new Map()); }, [keyword, scope, filter, cloudArchived, selectedProject]);
  const folds = keyword ? searchFolds : expandedProjects;
  const fold = keyword ? (key: string, next: boolean) => setSearchFolds(old => new Map(old).set(key, next)) : toggleProject;
  const fetchTasks = useCallback(async (cursor: string | null, signal: AbortSignal) => {
    const page = await api.fetchCloudTasks({ limit: 50, archived: cloudArchived, cursor, signal });
    return { rows: page.tasks, next: page.hasMore ? page.nextCursor || null : null };
  }, [api, cloudArchived]);
  const cloud = useHistoryPages(fetchTasks, cloudTaskKey);

  const openCloudTask = (task: CloudTaskSummary) => {
    if (ios) Keyboard.dismiss();
    router.push({
      pathname: "/cloud-task/[deviceId]/[taskId]",
      params: { deviceId: task.deviceId, taskId: task.id }
    });
  };

  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [approvalSheetOpen, setApprovalSheetOpen] = useState(false);
  const [deviceSheetOpen, setDeviceSheetOpen] = useState(false);
  const deviceExit = useSheetExit(() => setDeviceSheetOpen(false));

  useEffect(() => {
    if (!approvalId || !approvals.some((approval) => approval.approvalId === approvalId)) return;
    setApprovalSheetOpen(true);
    router.setParams({ approvalId: undefined });
  }, [approvalId, approvals, router]);

  useEffect(() => {
    if (!resyncedAt) return;
    setResyncHint(true);
    const timer = setTimeout(() => setResyncHint(false), 4000);
    return () => clearTimeout(timer);
  }, [resyncedAt]);

  const incompatibleHint = (() => {
    if (state !== "failed" || !error) return null;
    if (error.includes("client-too-old")) return "桌面端要求更高的协议版本，请升级移动端后重新配对";
    if (error.includes("server-too-old")) return "桌面端协议版本过低，请升级桌面端后重新配对";
    if (error.includes("legacy-disabled")) return "桌面端已锁定端到端加密 v2，请重新配对";
    if (error.includes("pin-mismatch") || error.includes("bad-transcript")) return "端到端握手校验失败，请重新配对桌面端";
    return null;
  })();

  const activePairingId = active?.pairingId;
  useEffect(() => {
    setQuery("");
    setSelectedProject(null);
    setProjectPickerOpen(false);
    setFilter((current) => (current === "review" ? "all" : current));
  }, [activePairingId]);

  const selectedProjectObj = useMemo(
    () => projects.find((p) => p.path === selectedProject) ?? null,
    [projects, selectedProject]
  );

  useEffect(() => {
    if (selectedProject && !selectedProjectObj) setSelectedProject(null);
  }, [selectedProject, selectedProjectObj]);

  const hasReviews = tasks.some((task) => currentBotReview(task)?.state === "pending");
  const filters = hasReviews || filter === "review"
    ? FILTER_OPTIONS
    : FILTER_OPTIONS.filter((option) => option.value !== "review");

  const projectPathFilter = selectedProjectObj ? taskProjectPath(selectedProjectObj.path) : null;
  const scopedBaseTasks = useMemo(
    () => tasks.filter((task) => projectPathFilter === null || taskProjectPath(task.workspacePath) === projectPathFilter),
    [projectPathFilter, tasks]
  );

  const filterCounts = useMemo<Record<TaskFilter, number>>(() => ({
    all: scopedBaseTasks.length,
    running: scopedBaseTasks.filter((t) => matchesTaskFilter(t.status, "running", currentBotReview(t)?.state)).length,
    review: scopedBaseTasks.filter((t) => matchesTaskFilter(t.status, "review", currentBotReview(t)?.state)).length,
    done: scopedBaseTasks.filter((t) => matchesTaskFilter(t.status, "done", currentBotReview(t)?.state)).length,
    archived: archivedTasks.filter((t) => projectPathFilter === null || taskProjectPath(t.workspacePath) === projectPathFilter).length
  }), [archivedTasks, projectPathFilter, scopedBaseTasks]);

  const visibleTasks = useMemo(() => {
    const base = filter === "archived" ? archivedTasks : tasks;
    return base.filter(
      (task) =>
        (!keyword || matches(task, projects.find(project => project.path === task.workspacePath)?.name)) &&
        matchesTaskFilter(task.status, filter, currentBotReview(task)?.state) &&
        (projectPathFilter === null || taskProjectPath(task.workspacePath) === projectPathFilter)
    );
  }, [archivedTasks, filter, projectPathFilter, tasks, keyword, matches, projects]);

  // A running task appears only once, above the grouped history.
  const spotlightTasks = useMemo(
    () => (scope === "live" && filter === "all" ? visibleTasks.filter((t) => isTaskActive(t.status)) : []),
    [filter, scope, visibleTasks]
  );
  const directoryTasks = useMemo(() => {
    if (spotlightTasks.length === 0) return visibleTasks;
    const spotlightIds = new Set(spotlightTasks.map((t) => t.id));
    return visibleTasks.filter((t) => !spotlightIds.has(t.id));
  }, [spotlightTasks, visibleTasks]);

  const liveGroups = useMemo(
    () =>
      groupProjectTasks(
        directoryTasks,
        "desktop",
        activePairingId ?? "",
        new Map(projects.map((project) => [taskProjectPath(project.path), project.name]))
      ),
    [activePairingId, directoryTasks, projects]
  );
  const cloudGroups = useMemo(() => groupProjectTasks(
    keyword ? cloud.rows.filter(task => matches(task)) : cloud.rows, "cloud", ""
  ), [cloud.rows, keyword, matches]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([refresh(), cloud.load()]);
    } finally {
      setRefreshing(false);
    }
  };

  const deviceDotColor = !active
    ? theme.textTertiary
    : peerOnline
      ? theme.green
      : state === "connecting" || state === "handshaking" || state === "reconnecting"
        ? theme.amber
        : theme.textTertiary;

  const devicePillLabel = !active
    ? "未连接桌面"
    : state === "connecting"
      ? `${active.hostName} · 连接中`
      : state === "handshaking"
        ? `${active.hostName} · 握手中`
        : state === "reconnecting"
          ? `${active.hostName} · 重连中`
          : peerOnline
            ? active.hostName
            : `${active.hostName} · 离线`;

  const openLiveTask = (id: string) => {
    if (ios) Keyboard.dismiss();
    router.push({ pathname: "/task/[id]", params: { id } });
  };
  const pendingApprovals = approvals.filter((item) => !item.status || item.status === "pending");

  return (
    <Screen>
      {ios ? <TaskToolbar scope={scope} changeScope={setScope} query={query} setQuery={setQuery}
        menu={openDrawer} paired={!!active} online={peerOnline}
        create={() => peerOnline ? setNewTaskOpen(true) : router.push("/pair")}
        device={devicePillLabel} deviceLabel={`桌面设备：${devicePillLabel}${peerOnline ? `，端到端加密 v${protocol}` : ""}`}
        devices={() => setDeviceSheetOpen(true)} filter={filter} filters={filters} counts={filterCounts} setFilter={setFilter}
        project={selectedProjectObj?.name} clearProject={() => setSelectedProject(null)}
        pickProject={projects.length ? () => setProjectPickerOpen(true) : undefined}
        archived={cloudArchived} setArchived={setCloudArchived} /> : <>
      <PageHeader title="任务" onMenu={openDrawer}
        right={peerOnline ? (
          <PressableScale accessibilityLabel="发起新任务" onPress={() => setNewTaskOpen(true)}
            scaleTo={pressScale.strong} haptic={Haptics.ImpactFeedbackStyle.Light}
            style={[styles.newBtn, { backgroundColor: theme.accent }]}>
            <Plus size={23} color={theme.accentContrast} strokeWidth={2.2} />
          </PressableScale>
        ) : <CircleButton icon={Scan} label="配对新的电脑" onPress={() => router.push("/pair")} />}>
        <PressableScale
          accessibilityLabel={`桌面设备：${devicePillLabel}${peerOnline ? `，端到端加密 v${protocol}` : ""}`}
          onPress={() => setDeviceSheetOpen(true)}
          containerStyle={{ maxWidth: "100%" }}
          style={[styles.devicePill, { backgroundColor: theme.bgSubtle }]}>
          <StatusDot color={deviceDotColor} pulse={peerOnline} size={7} />
          <Text style={[styles.devicePillText, { color: theme.textSecondary }]} numberOfLines={1}>
            {devicePillLabel}
          </Text>
          <ChevronDown size={14} color={theme.textSecondary} />
        </PressableScale>
      </PageHeader>
      <View style={[styles.controlBand, { borderBottomColor: theme.border }]}>
        <View style={styles.scopeRow}>
          <View style={styles.scopeTrack}>
            <Segmented<TaskScope> options={[{ value: "live", label: "本机实时" }, { value: "cloud", label: "云端历史" }]}
              value={scope} onChange={next => { setQuery(""); setScope(next); }} />
          </View>
          {scope === "live" && active && projects.length > 0 ? (
            <PressableScale
              containerStyle={styles.filterWrap}
              accessibilityLabel={selectedProjectObj ? `已筛选项目：${selectedProjectObj.name}` : "筛选项目"}
              onPress={() => setProjectPickerOpen(true)}
              scaleTo={pressScale.subtle}
              style={[
                styles.projectFilterPill,
                {
                  backgroundColor: selectedProjectObj ? theme.accent : theme.bgSubtle,
                  borderColor: selectedProjectObj ? theme.accent : theme.border
                }
              ]}
            >
              <Folder size={13} color={selectedProjectObj ? theme.accentContrast : theme.textSecondary} strokeWidth={1.9} />
              <Text
                style={[styles.projectFilterText, { color: selectedProjectObj ? theme.accentContrast : theme.textSecondary }]}
                numberOfLines={1}
              >
                {selectedProjectObj ? selectedProjectObj.name : "全部项目"}
              </Text>
              <ChevronDown size={12} color={selectedProjectObj ? theme.accentContrast : theme.textTertiary} strokeWidth={2.1} />
            </PressableScale>
          ) : scope === "cloud" ? (
            <PressableScale
              accessibilityRole="switch" accessibilityState={{ checked: cloudArchived }}
              accessibilityLabel="已归档"
              onPress={() => {
                void Haptics.selectionAsync().catch(() => undefined);
                setCloudArchived((prev) => !prev);
              }}
              style={[styles.projectFilterPill, { backgroundColor: cloudArchived ? theme.accentSoft : theme.bg }]}>
              <ArchiveBox size={16} color={cloudArchived ? theme.accent : theme.textSecondary} />
              <Text style={[styles.projectFilterText, { color: cloudArchived ? theme.accent : theme.textSecondary }]}>已归档</Text>
              {cloudArchived && <Check size={14} color={theme.accent} />}
            </PressableScale>
          ) : null}
        </View>

        {scope === "live" && active ? (
          <View style={styles.railRow}>
            <FilterChips<TaskFilter> groupLabel="任务状态" horizontal
              options={filters.map(item => ({ ...item, count: filterCounts[item.value] || undefined }))}
              value={filter} onChange={setFilter} />
            {resyncHint ? <Pill label="已重同步" tone="blue" /> : null}
          </View>
        ) : scope === "cloud" ? (
          <View style={styles.cloudBar}>
            <Text style={[styles.cloudBarText, { color: theme.textTertiary }]} numberOfLines={1}>
              {peerOnline && active
                ? "切回本机实时可追问和审批"
                : "仅查看电脑同步的记录"}
            </Text>
            <PressableScale
              accessibilityLabel="刷新云端任务"
              disabled={cloud.busy === "refresh"}
              onPress={() => void cloud.load()}
              scaleTo={pressScale.subtle}
              style={styles.cloudRefreshBtn}
            >
              <Text style={[styles.cloudRefreshText, { color: theme.blue }]}>
                {cloud.busy === "refresh" ? "读取中…" : "刷新"}
              </Text>
            </PressableScale>
          </View>
        ) : null}
      </View>
      </>}

      <ScrollView
        keyboardDismissMode={ios ? "interactive" : undefined}
        automaticallyAdjustKeyboardInsets={ios}
        contentContainerStyle={[
          styles.content,
          !ios && pendingApprovals.length > 0 && styles.contentWithFloatingDock
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handleRefresh()}
            tintColor={theme.textTertiary}
          />
        }
      >
        {ios && pendingApprovals.length > 0 && <ListRow title={pendingApprovals.length + " 项待审批"}
          icon={ShieldCheck} chevron onPress={() => { Keyboard.dismiss(); setApprovalSheetOpen(true); }} />}
        {error ? <Banner text={error} tone="red" onDismiss={clearError} /> : null}
        {incompatibleHint ? <Banner text={incompatibleHint} tone="amber" /> : null}
        {pairingWarning ? (
          <View style={styles.bannerGap}>
            <Banner text={pairingWarning} tone="amber" />
            <Button label="重新验证配对" variant="ghost" onPress={retryPairings} />
          </View>
        ) : null}

        {scope === "live" ? (
          !active ? (
            <Appear style={styles.unpaired}>
              <EmptyState
                icon={PlugZap}
                artwork={<ConnectionArt />}
                title="连接桌面端"
                subtitle="连接电脑后，可以随时查看进度、跟进任务和处理审批。"
                actionLabel="扫码或粘贴配对链接"
                onAction={() => router.push("/pair")}
              />
              {pairings.length > 0 ? (
                <>
                  <SectionLabel>已配对设备</SectionLabel>
                  <View style={[styles.cardList, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
                    {pairings.map((pairing, idx) => (
                      <ListRow
                        key={pairing.pairingId}
                        icon={Laptop}
                        title={pairing.hostName}
                        subtitle={pairing.platform}
                        hideBorder={idx === pairings.length - 1}
                        right={
                          <Button label="连接" size="sm" variant="secondary" onPress={() => connect(pairing)} />
                        }
                      />
                    ))}
                  </View>
                </>
              ) : null}
            </Appear>
          ) : (
            <Appear style={styles.feedStack}>
              {!peerOnline ? (
                <Banner
                  text={ios ? "电脑已离线，暂时无法操作任务。可切换到「云端历史」查看记录。" : "桌面端离线：实时追问、审批、停止和文件控制已禁用。可切换顶部「云端历史」查看历史。"}
                  tone="amber"
                />
              ) : null}

              {spotlightTasks.length > 0 ? (
                <View style={styles.spotlightSection}>
                  <View style={styles.spotlightHeader}>
                    <Text style={[styles.spotlightHeading, { color: theme.textTertiary }]}>正在执行</Text>
                    <Text style={[styles.spotlightSub, { color: theme.textTertiary }]}>
                      {spotlightTasks.length} 项任务
                    </Text>
                  </View>
                  <View style={styles.spotlightList}>
                    {spotlightTasks.map((task) => (
                      <TaskRow
                        key={task.id}
                        task={task}
                        approvals={approvals}
                        spotlight
                        onPress={() => openLiveTask(task.id)}
                      />
                    ))}
                  </View>
                </View>
              ) : null}

              {!visibleTasks.length && (keyword || filter !== "all" || selectedProjectObj) ? (
                <EmptyState
                  icon={ListChecks}
                  title={keyword ? "没有找到匹配的任务" : filter === "review" ? "当前没有待验收的结果" : ios ? "没有符合筛选条件的任务" : "没有符合筛选条件的会话"}
                  actionLabel="清除筛选"
                  onAction={() => { setQuery(""); setFilter("all"); setSelectedProject(null); }}
                />
              ) : !visibleTasks.length ? (
                <EmptyState
                  icon={ListChecks}
                  title={ios ? "还没有任务" : "还没有会话"}
                  subtitle={
                    peerOnline
                      ? "点击右上角 + 发起一条新任务，给电脑下发指令。"
                      : "桌面端上线后会自动同步会话列表。"
                  }
                  actionLabel={peerOnline ? "发起新任务" : undefined}
                  onAction={peerOnline ? () => setNewTaskOpen(true) : undefined}
                />
              ) : liveGroups.length > 0 ? (
                <ProjectTaskGroups
                  key={JSON.stringify([activePairingId, filter, selectedProjectObj?.path])}
                  groups={liveGroups}
                  expanded={folds} searching={!!keyword}
                  onToggle={fold}
                  approvals={approvals}
                  onTask={task => openLiveTask(task.id)}
                />
              ) : null}
            </Appear>
          )
        ) : (
          <Appear style={styles.feedStack}>
            {cloud.error ? (
              <View style={styles.bannerGap}>
                <Banner text={cloud.error.message} tone="red" />
                <Button
                  label={cloud.error.mode === "older" ? "重试加载更早任务" : "重试读取云端任务"}
                  variant="ghost"
                  size="sm"
                  onPress={() => void cloud.load(cloud.error?.mode)}
                />
              </View>
            ) : null}
            {cloudGroups.length ? (
              <ProjectTaskGroups
                key={String(cloudArchived)}
                groups={cloudGroups}
                expanded={folds} searching={!!keyword}
                onToggle={fold}
                readOnly
                onTask={openCloudTask}
              />
            ) : keyword && !cloud.error && !cloud.busy ? (
              <EmptyState icon={Search} title="已加载的任务中没有匹配项"
                actionLabel="清空搜索" onAction={() => setQuery("")} />
            ) : !cloud.error ? (
              <EmptyState
                icon={ListChecks}
                title={cloud.busy ? "正在读取云端任务…" : cloudArchived ? "暂无已归档的云端任务" : "暂无云端任务"}
                artwork={!active && !cloud.busy && !cloudArchived ? <ConnectionArt /> : undefined}
                subtitle={cloud.busy ? undefined : cloudArchived ? "归档的任务会出现在这里。" : "在电脑上开启历史同步，或连接电脑查看实时进度。"}
                actionLabel={!active && !cloud.busy && !cloudArchived ? "连接电脑" : undefined}
                onAction={() => router.push("/pair")}
              />
            ) : null}
            {cloud.next !== null && !cloud.error ? (
              <Button
                label={cloud.busy === "older" ? "正在加载…" : "加载更早云端任务"}
                variant="ghost"
                size="sm"
                loading={cloud.busy === "older"}
                disabled={cloud.busy !== null}
                onPress={() => void cloud.load("older")}
              />
            ) : null}
          </Appear>
        )}
      </ScrollView>

      {/* Floating Pending Approval Pill anchored above TabBar */}
      {!ios && pendingApprovals.length > 0 ? (
        <View style={styles.floatingApprovalWrap} pointerEvents="box-none">
          <PressableScale
            accessibilityLabel={`${pendingApprovals.length} 项操作等待审批，${pendingApprovals[0].summary}，去处理`}
            onPress={() => setApprovalSheetOpen(true)}
            scaleTo={pressScale.subtle}
            style={[
              styles.floatingApprovalPill,
              shadow("floating", theme),
              { backgroundColor: theme.bgElevated, borderColor: theme.amberBorder }
            ]}
          >
            <View style={[styles.floatingRail, { backgroundColor: theme.amber }]} />
            <StatusDot color={theme.amber} pulse size={7} />
            <ShieldCheck size={15} color={theme.amber} strokeWidth={2} />
            <Text style={[styles.floatingApprovalText, { color: theme.text }]} numberOfLines={1}>
              {pendingApprovals.length} 项待审批 · {pendingApprovals[0].summary}
            </Text>
            <View style={styles.floatingApprovalCta}>
              <Text style={[styles.floatingApprovalCtaText, { color: theme.amber }]}>去处理</Text>
              <ChevronRight size={14} color={theme.amber} strokeWidth={2.2} />
            </View>
          </PressableScale>
        </View>
      ) : null}

      <Sheet art="folder" visible={projectPickerOpen} onClose={() => setProjectPickerOpen(false)} title="筛选项目">
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheetBody}>
          <ListRow
            icon={Folder}
            title="所有项目"
            selected={!selectedProject}
            right={!selectedProject ? <Check size={17} color={theme.text} /> : undefined}
            onPress={() => { setSelectedProject(null); setProjectPickerOpen(false); }}
          />
          {projects.map((project, index) => (
            <ListRow
              key={project.path}
              icon={Folder}
              title={project.name}
              subtitle={project.path}
              selected={selectedProject === project.path}
              hideBorder={index === projects.length - 1}
              right={selectedProject === project.path ? <Check size={17} color={theme.text} /> : undefined}
              onPress={() => { setSelectedProject(project.path); setProjectPickerOpen(false); }}
            />
          ))}
        </ScrollView>
      </Sheet>

      <Sheet art="device" visible={deviceSheetOpen} onDismiss={deviceExit.onDismiss} onClose={() => setDeviceSheetOpen(false)} title="桌面设备">
        <ScrollView contentContainerStyle={styles.sheetBody}>
          {active ? (
            <ListRow
              icon={RefreshCw}
              title="刷新任务与项目列表"
              subtitle={peerOnline ? `在线 · 端到端加密 v${protocol}` : "桌面端当前离线"}
              onPress={() => {
                setDeviceSheetOpen(false);
                void handleRefresh();
              }}
            />
          ) : null}

          <ListRow
            icon={QrCode}
            title="配对新的桌面端"
            subtitle="扫码或粘贴配对链接"
            chevron
            onPress={() => deviceExit.leave(() => router.push("/pair"))}
          />

          {pairings.length > 0 ? (
            <>
              <SectionLabel>已配对设备</SectionLabel>
              {pairings.map((pairing, idx) => {
                const isCurrent = pairing.pairingId === active?.pairingId;
                return (
                  <ListRow
                    key={pairing.pairingId}
                    icon={Laptop}
                    title={pairing.hostName}
                    subtitle={pairing.platform}
                    hideBorder={idx === pairings.length - 1}
                    right={
                      isCurrent ? (
                        <Button
                          label="断开"
                          size="sm"
                          variant="ghost"
                          onPress={() => {
                            disconnect();
                            setDeviceSheetOpen(false);
                          }}
                        />
                      ) : (
                        <Button
                          label="切换"
                          size="sm"
                          variant="secondary"
                          onPress={() => {
                            connect(pairing);
                            setDeviceSheetOpen(false);
                          }}
                        />
                      )
                    }
                  />
                );
              })}
            </>
          ) : (
            <Text style={[styles.hint, { color: theme.textTertiary }]}>还没有已配对的桌面端</Text>
          )}
        </ScrollView>
      </Sheet>

      <ApprovalSheet visible={approvalSheetOpen} onClose={() => setApprovalSheetOpen(false)} />
      <NewTaskSheet
        visible={newTaskOpen}
        onClose={() => setNewTaskOpen(false)}
        initialWorkspace={selectedProjectObj?.path}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  devicePill: {
    flexDirection: "row", alignItems: "center", gap: 6, minHeight: 40,
    paddingHorizontal: 11, borderRadius: radius.pill
  },
  devicePillText: { ...typeScale.footnote, flexShrink: 1 },
  newBtn: { width: 44, height: 44, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" },
  controlBand: { paddingHorizontal: spacing.l, paddingVertical: spacing.s, borderBottomWidth: ios ? 0 : StyleSheet.hairlineWidth, gap: spacing.xs },
  scopeRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.s },
  scopeTrack: { flex: 1, maxWidth: 300 },
  filterWrap: { maxWidth: "35%" },
  projectFilterPill: {
    flexDirection: "row", alignItems: "center", gap: 4, minHeight: 44,
    paddingHorizontal: 9, borderRadius: radius.m
  },
  projectFilterText: { ...typeScale.footnote, fontWeight: "500", flexShrink: 1 },
  railRow: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  cloudBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.s,
    paddingHorizontal: 3
  },
  cloudBarText: {
    ...typeScale.caption,
    fontWeight: "400",
    flex: 1
  },
  cloudRefreshBtn: {
    minHeight: 40,
    justifyContent: "center",
    paddingHorizontal: spacing.xs
  },
  cloudRefreshText: {
    ...typeScale.caption,
    fontWeight: "600"
  },
  content: {
    paddingHorizontal: spacing.l,
    paddingTop: ios ? 12 : spacing.m,
    ...(ios && { paddingHorizontal: 20 }),
    paddingBottom: spacing.xxl
  },
  contentWithFloatingDock: {
    paddingBottom: 84
  },
  feedStack: {
    gap: spacing.l
  },
  bannerGap: {
    gap: spacing.s
  },
  unpaired: {
    paddingTop: spacing.m
  },
  cardList: {
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    overflow: "hidden"
  },
  spotlightSection: {
    gap: spacing.s
  },
  spotlightHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 2
  },
  spotlightHeading: {
    ...typeScale.caption,
    fontWeight: "600"
  },
  spotlightSub: {
    ...typeScale.caption,
    fontWeight: "400",
    fontVariant: ["tabular-nums"]
  },
  spotlightList: {
    gap: ios ? 0 : spacing.s
  },
  floatingApprovalWrap: {
    position: "absolute",
    left: spacing.m,
    right: spacing.m,
    bottom: spacing.s + 2
  },
  floatingApprovalPill: {
    minHeight: 46,
    borderRadius: radius.m,
    borderWidth: 1,
    paddingLeft: spacing.m + 4,
    paddingRight: spacing.m,
    paddingVertical: spacing.s,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    overflow: "hidden"
  },
  floatingRail: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 3
  },
  floatingApprovalText: {
    ...typeScale.footnote,
    fontWeight: "600",
    flex: 1
  },
  floatingApprovalCta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2
  },
  floatingApprovalCtaText: {
    ...typeScale.caption,
    fontWeight: "700"
  },
  sheetBody: {
    paddingHorizontal: spacing.l,
    paddingBottom: spacing.xl
  },
  hint: {
    ...typeScale.footnote,
    textAlign: "center",
    paddingVertical: spacing.l
  }
});
