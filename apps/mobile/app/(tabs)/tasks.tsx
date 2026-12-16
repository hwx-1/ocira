import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  Check,
  Folder,
  Laptop,
  ListChecks,
  Menu,
  MoreHorizontal,
  PlugZap,
  Plus,
  QrCode,
  RefreshCw,
  ShieldCheck
} from "lucide-react-native";
import { ApprovalSheet } from "@/components/ApprovalSheet";
import {
  CircleButton,
  FilterChips,
  ListRow,
  PillGroup,
  SectionLabel,
  TopBar
} from "@/components/ChatChrome";
import { NewTaskSheet } from "@/components/NewTaskSheet";
import { ProjectTaskGroups } from "@/components/ProjectTaskGroups";
import { Appear, Banner, Button, EmptyState, Pill, Screen, Sheet } from "@/components/ui";
import { useHistoryPages } from "@/lib/history-pages";
import { currentBotReview } from "@/lib/bot-review";
import { groupProjectTasks, matchesTaskFilter, taskProjectPath, type TaskFilter } from "@/lib/task-project-groups";
import type { CloudTaskSummary } from "@/lib/types";
import { useDrawer } from "@/state/drawer";
import { useRemote } from "@/state/remote";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { spacing, typeScale } from "@/theme/tokens";

const cloudTaskKey = (task: CloudTaskSummary) => JSON.stringify([task.deviceId, task.id]);

const FILTER_OPTIONS: Array<{ value: TaskFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "running", label: "进行中" },
  { value: "review", label: "待验收" },
  { value: "done", label: "已结束" },
  { value: "archived", label: "已归档" }
];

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

  const [filter, setFilter] = useState<TaskFilter>("all");
  const [expandedProjects, setExpandedProjects] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const toggleProject = useCallback((key: string, next: boolean) => {
    setExpandedProjects((current) => new Map(current).set(key, next));
  }, []);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [resyncHint, setResyncHint] = useState(false);

  const [cloudArchived, setCloudArchived] = useState(false);
  const fetchTasks = useCallback(async (cursor: string | null, signal: AbortSignal) => {
    const page = await api.fetchCloudTasks({ limit: 50, archived: cloudArchived, cursor, signal });
    return { rows: page.tasks, next: page.hasMore ? page.nextCursor || null : null };
  }, [api, cloudArchived]);
  const cloud = useHistoryPages(fetchTasks, cloudTaskKey);

  const openCloudTask = (task: CloudTaskSummary) => {
    router.push({
      pathname: "/cloud-task/[deviceId]/[taskId]",
      params: { deviceId: task.deviceId, taskId: task.id }
    });
  };

  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [approvalSheetOpen, setApprovalSheetOpen] = useState(false);
  const [deviceSheetOpen, setDeviceSheetOpen] = useState(false);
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
    setSelectedProject(null);
    setProjectPickerOpen(false);
    setFilter((current) => current === "review" ? "all" : current);
  }, [activePairingId]);

  const selectedProjectObj = useMemo(
    () => projects.find((p) => p.path === selectedProject) ?? null,
    [projects, selectedProject]
  );

  useEffect(() => {
    if (selectedProject && !selectedProjectObj) setSelectedProject(null);
  }, [selectedProject, selectedProjectObj]);

  const hasReviews = tasks.some(task => currentBotReview(task)?.state === "pending");
  const filters = hasReviews || filter === "review" ? FILTER_OPTIONS : FILTER_OPTIONS.filter(option => option.value !== "review");
  const visibleTasks = useMemo(() => {
    const base = filter === "archived" ? archivedTasks : tasks;
    const path = selectedProjectObj ? taskProjectPath(selectedProjectObj.path) : null;
    return base.filter((task) => matchesTaskFilter(task.status, filter, currentBotReview(task)?.state) &&
      (path === null || taskProjectPath(task.workspacePath) === path));
  }, [archivedTasks, filter, selectedProjectObj, tasks]);

  const liveGroups = useMemo(() => groupProjectTasks(
    visibleTasks, "desktop", activePairingId ?? "", new Map(projects.map((project) => [taskProjectPath(project.path), project.name]))
  ), [activePairingId, projects, visibleTasks]);
  const cloudGroups = useMemo(() => groupProjectTasks(cloud.rows, "cloud", ""), [cloud.rows]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([refresh(), cloud.load()]);
    } finally {
      setRefreshing(false);
    }
  };

  const connectionLabel =
    state === "connecting"
      ? "连接中"
      : state === "handshaking"
        ? "握手中"
        : state === "reconnecting"
          ? "重连中"
          : peerOnline
            ? `在线 · 端到端加密 v${protocol}`
            : "桌面端离线 · 显示上次同步内容";

  return (
    <Screen>
      <TopBar
        left={<CircleButton icon={Menu} label="打开历史与菜单" onPress={openDrawer} />}
        title="任务"
        right={
          <PillGroup>
            {[
              <CircleButton
                key="new"
                icon={Plus}
                label={peerOnline ? "发起新任务" : "桌面离线，无法发起新任务"}
                onPress={() => setNewTaskOpen(true)}
                disabled={!peerOnline}
                flat
              />,
              <CircleButton
                key="more"
                icon={MoreHorizontal}
                label="设备与刷新"
                onPress={() => setDeviceSheetOpen(true)}
                flat
              />
            ]}
          </PillGroup>
        }
      />

      <ScrollView
        contentContainerStyle={styles.content}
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
        {error ? <Banner text={error} tone="red" onDismiss={clearError} /> : null}
        {incompatibleHint ? <Banner text={incompatibleHint} tone="amber" /> : null}
        {pairingWarning ? (
          <>
            <Banner text={pairingWarning} tone="amber" />
            <Button label="重新验证配对" variant="ghost" onPress={retryPairings} />
          </>
        ) : null}

        {!active ? (
          <Appear style={styles.unpaired}>
            <EmptyState
              icon={PlugZap}
              title="连接桌面端"
              subtitle="在桌面端「设置 → 连接 → 远程操作」生成配对码，扫码或粘贴链接即可远程操控。"
              actionLabel="扫码或粘贴配对链接"
              onAction={() => router.push("/pair")}
            />

            {pairings.length > 0 ? (
              <>
                <SectionLabel>已配对设备</SectionLabel>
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
              </>
            ) : null}
          </Appear>
        ) : (
          <Appear>
            <ListRow
              icon={Laptop}
              iconColor={peerOnline ? theme.text : theme.textTertiary}
              title={active.hostName}
              subtitle={connectionLabel}
              chevron
              onPress={() => setDeviceSheetOpen(true)}
            />
            {!peerOnline ? (
              <Banner
                text="桌面端未连接：实时追问、审批、停止和文件控制已禁用。下方云端历史仍可只读浏览。"
                tone="amber"
              />
            ) : null}

            {approvals.length > 0 ? (
              <ListRow
                icon={ShieldCheck}
                iconColor={theme.amber}
                title={`${approvals.length} 项操作等待审批`}
                subtitle={`${approvals[0].summary} · 需要你确认`}
                chevron
                onPress={() => setApprovalSheetOpen(true)}
              />
            ) : null}

            <SectionLabel
              actionLabel={projects.length > 0 ? "筛选项目" : undefined}
              onAction={projects.length > 0 ? () => setProjectPickerOpen(true) : undefined}
            >
              {selectedProjectObj ? `会话 · ${selectedProjectObj.name}` : "桌面会话"}
            </SectionLabel>

            <View style={styles.filterRow}>
              <FilterChips groupLabel="桌面会话状态" options={filters} value={filter} onChange={setFilter} />
              {resyncHint ? <Pill label="已重同步" tone="blue" /> : null}
            </View>

            {!visibleTasks.length && (filter !== "all" || selectedProjectObj) ? (
              <EmptyState
                icon={ListChecks}
                title={filter === "review" ? "当前没有待验收的结果" : "没有符合筛选条件的会话"}
                actionLabel="清除筛选"
                onAction={() => { setFilter("all"); setSelectedProject(null); }}
              />
            ) : !visibleTasks.length ? (
              <EmptyState
                icon={ListChecks}
                title="还没有会话"
                subtitle={
                  peerOnline
                    ? "点击右上角 + 发起一条新任务，给电脑下发指令。"
                    : "桌面端上线后会自动同步会话列表。"
                }
                actionLabel={peerOnline ? "发起新任务" : undefined}
                onAction={peerOnline ? () => setNewTaskOpen(true) : undefined}
              />
            ) : (
              <ProjectTaskGroups key={JSON.stringify([activePairingId, filter, selectedProjectObj?.path])} groups={liveGroups} expanded={expandedProjects} onToggle={toggleProject}
                approvals={approvals} onTask={(task) => router.push({ pathname: "/task/[id]", params: { id: task.id } })} />
            )}
          </Appear>
        )}

        <View style={styles.cloudSection}>
          <SectionLabel
            actionLabel={cloud.busy === "refresh" ? "读取中…" : "刷新"}
            actionDisabled={cloud.busy === "refresh"}
            onAction={() => void cloud.load()}
          >
            云端任务历史（只读）
          </SectionLabel>
          <FilterChips
            options={[{ value: "current" as const, label: "未归档" }, { value: "archived" as const, label: "已归档" }]}
            groupLabel="云端任务历史"
            value={cloudArchived ? "archived" : "current"}
            onChange={(value) => setCloudArchived(value === "archived")}
          />
          <Text style={[styles.cloudHint, { color: theme.textSecondary }]}>
            {peerOnline && active
              ? "这里汇总各设备已同步的任务。要追问、审批或停止，请打开对应电脑的实时会话。"
              : "这里仅显示已同步的记录。连接电脑后才能追问、审批或停止任务。"}
          </Text>
          {cloud.error ? (
            <>
              <Banner text={cloud.error.message} tone="red" />
              <Button
                label={cloud.error.mode === "older" ? "重试加载更早任务" : "重试读取云端任务"}
                variant="ghost" size="sm" onPress={() => void cloud.load(cloud.error?.mode)}
              />
            </>
          ) : null}
          {cloud.rows.length ? (
            <ProjectTaskGroups key={String(cloudArchived)} groups={cloudGroups} expanded={expandedProjects} onToggle={toggleProject}
              readOnly onTask={openCloudTask} />
          ) : !cloud.error ? (
            <Text accessibilityLiveRegion="polite" style={[styles.cloudEmpty, { color: theme.textSecondary }]}>
              {cloud.busy ? "正在读取云端任务…" : cloudArchived ? "暂无已归档的云端任务。" :
                "暂无已同步的云端任务。桌面端开启历史同步后，任务会显示在这里。"}
            </Text>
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
        </View>
      </ScrollView>

      <Sheet visible={projectPickerOpen} onClose={() => setProjectPickerOpen(false)} title="筛选项目">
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

      {/* 设备切换与刷新抽屉 */}
      <Sheet visible={deviceSheetOpen} onClose={() => setDeviceSheetOpen(false)} title="桌面设备">
        <ScrollView contentContainerStyle={styles.sheetBody}>
          {active ? (
            <ListRow
              icon={RefreshCw}
              title="刷新任务与项目列表"
              subtitle="从桌面端重新同步最新状态"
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
            onPress={() => {
              setDeviceSheetOpen(false);
              router.push("/pair");
            }}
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
  content: {
    paddingHorizontal: spacing.l,
    paddingBottom: spacing.xxl
  },
  unpaired: {
    paddingTop: spacing.m
  },
  filterRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.s
  },
  sheetBody: {
    paddingHorizontal: spacing.l,
    paddingBottom: spacing.xl
  },
  cloudSection: {
    marginTop: spacing.xl,
    paddingTop: spacing.m,
    gap: spacing.s
  },
  cloudHint: {
    ...typeScale.footnote,
    lineHeight: 19
  },
  cloudEmpty: {
    ...typeScale.footnote,
    paddingVertical: spacing.m
  },
  hint: {
    ...typeScale.footnote,
    textAlign: "center",
    paddingVertical: spacing.l
  }
});
