import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { isTaskActive } from "@/lib/format";
import { groupProjectTasks, taskProjectPath } from "@/lib/task-project-groups";
import type { CloudTaskSummary } from "@/lib/types";
import { useDrawer } from "@/state/drawer";
import { useRemote } from "@/state/remote";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { spacing, typeScale } from "@/theme/tokens";

type TaskFilter = "all" | "running" | "done" | "archived";

const FILTER_OPTIONS: Array<{ value: TaskFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "running", label: "进行中" },
  { value: "done", label: "已结束" },
  { value: "archived", label: "已归档" }
];

export default function TasksScreen() {
  const router = useRouter();
  const { approvalId } = useLocalSearchParams<{ approvalId?: string }>();
  const { theme } = useTheme();
  const { openDrawer } = useDrawer();
  const { api } = useSession();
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

  const [cloudTasks, setCloudTasks] = useState<CloudTaskSummary[]>([]);
  const [cloudHasMore, setCloudHasMore] = useState(false);
  const [cloudCursor, setCloudCursor] = useState<string | null>(null);
  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudLoadingMore, setCloudLoadingMore] = useState(false);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const cloudRequestRef = useRef(0);
  const cloudLoadingMoreRef = useRef(false);

  const loadCloudTasks = useCallback(
    async (reset = true) => {
      if (reset) {
        const requestId = ++cloudRequestRef.current;
        setCloudLoading(true);
        setCloudError(null);
        try {
          const page = await api.fetchCloudTasks({ limit: 50 });
          if (cloudRequestRef.current !== requestId) return;
          setCloudTasks(page.tasks);
          setCloudHasMore(page.hasMore);
          setCloudCursor(page.nextCursor);
        } catch (err) {
          if (cloudRequestRef.current === requestId) {
            setCloudError(err instanceof Error ? err.message : String(err));
          }
        } finally {
          if (cloudRequestRef.current === requestId) setCloudLoading(false);
        }
        return;
      }
      if (!cloudHasMore || !cloudCursor || cloudLoadingMoreRef.current) return;
      cloudLoadingMoreRef.current = true;
      const generation = cloudRequestRef.current;
      setCloudLoadingMore(true);
      try {
        const page = await api.fetchCloudTasks({ limit: 50, cursor: cloudCursor });
        if (cloudRequestRef.current !== generation) return;
        setCloudTasks((current) => {
          const seen = new Set(current.map((task) => `${task.deviceId}:${task.id}`));
          return [...current, ...page.tasks.filter((task) => !seen.has(`${task.deviceId}:${task.id}`))];
        });
        setCloudHasMore(page.hasMore);
        setCloudCursor(page.nextCursor);
      } catch (err) {
        if (cloudRequestRef.current === generation) setCloudError(err instanceof Error ? err.message : String(err));
      } finally {
        cloudLoadingMoreRef.current = false;
        setCloudLoadingMore(false);
      }
    },
    [api, cloudCursor, cloudHasMore]
  );

  useEffect(() => {
    void loadCloudTasks(true);
    // 仅页面挂载时取首屏；翻页与下拉刷新由显式操作触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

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
  }, [activePairingId]);

  const selectedProjectObj = useMemo(
    () => projects.find((p) => p.path === selectedProject) ?? null,
    [projects, selectedProject]
  );

  const visibleTasks = useMemo(() => {
    const base =
      filter === "archived"
        ? archivedTasks
        : filter === "running"
          ? tasks.filter((task) => isTaskActive(task.status))
          : filter === "done"
            ? tasks.filter((task) => !isTaskActive(task.status))
            : tasks;
    if (!selectedProject) return base;
    return base.filter((task) => taskProjectPath(task.workspacePath) === taskProjectPath(selectedProject));
  }, [archivedTasks, filter, selectedProject, tasks]);

  const liveGroups = useMemo(() => groupProjectTasks(
    visibleTasks, "desktop", activePairingId ?? "", new Map(projects.map((project) => [taskProjectPath(project.path), project.name]))
  ), [activePairingId, projects, visibleTasks]);
  const cloudGroups = useMemo(() => groupProjectTasks(cloudTasks, "cloud", ""), [cloudTasks]);

  const handleRefresh = async () => {
    setRefreshing(true);
    await Promise.all([refresh(), loadCloudTasks(true)]);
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
              <FilterChips options={FILTER_OPTIONS} value={filter} onChange={setFilter} />
              {resyncHint ? <Pill label="已重同步" tone="blue" /> : null}
            </View>

            {visibleTasks.length === 0 ? (
              <EmptyState
                icon={ListChecks}
                title={filter === "archived" ? "没有归档会话" : "还没有会话"}
                subtitle={
                  peerOnline
                    ? "点击右上角 + 发起一条新任务，给电脑下发指令。"
                    : "桌面端上线后会自动同步会话列表。"
                }
                actionLabel={peerOnline ? "发起新任务" : undefined}
                onAction={peerOnline ? () => setNewTaskOpen(true) : undefined}
              />
            ) : (
              <ProjectTaskGroups key={activePairingId} groups={liveGroups} expanded={expandedProjects} onToggle={toggleProject}
                approvals={approvals} onTask={(task) => router.push({ pathname: "/task/[id]", params: { id: task.id } })} />
            )}
          </Appear>
        )}

        <View style={styles.cloudSection}>
          <SectionLabel
            actionLabel={cloudLoading ? "读取中…" : "刷新"}
            onAction={() => void loadCloudTasks(true)}
          >
            云端任务历史（只读）
          </SectionLabel>
          <Text style={[styles.cloudHint, { color: theme.textTertiary }]}>
            {peerOnline && active
              ? "独立于当前实时列表，汇总账号下各设备已同步的任务；不会冒充在线控制状态。"
              : "当前未连接桌面端，仅可查看已同步的云端任务与事件；追问、审批和停止等实时操作不可用。"}
          </Text>
          {cloudError ? (
            <Banner text={cloudError} tone="red" onDismiss={() => setCloudError(null)} />
          ) : null}
          {cloudTasks.length === 0 ? (
            cloudLoading ? (
              <Text style={[styles.cloudEmpty, { color: theme.textTertiary }]}>正在读取云端任务…</Text>
            ) : (
              <Text style={[styles.cloudEmpty, { color: theme.textTertiary }]}>
                暂无已同步的云端任务。桌面端开启历史同步后，长任务与事件会显示在这里。
              </Text>
            )
          ) : (
            <ProjectTaskGroups groups={cloudGroups} expanded={expandedProjects} onToggle={toggleProject}
              readOnly onTask={openCloudTask} />
          )}
          {cloudHasMore ? (
            <Button
              label={cloudLoadingMore ? "正在加载…" : "加载更早云端任务"}
              variant="ghost"
              size="sm"
              loading={cloudLoadingMore}
              disabled={cloudLoadingMore}
              onPress={() => void loadCloudTasks(false)}
            />
          ) : null}
        </View>
      </ScrollView>

      <Sheet visible={projectPickerOpen} onClose={() => setProjectPickerOpen(false)} title="筛选项目">
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheetBody}>
          <ListRow
            icon={Folder}
            title="所有项目"
            right={!selectedProject ? <Check size={17} color={theme.text} /> : undefined}
            onPress={() => { setSelectedProject(null); setProjectPickerOpen(false); }}
          />
          {projects.map((project, index) => (
            <ListRow
              key={project.path}
              icon={Folder}
              title={project.name}
              subtitle={project.path}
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
        initialWorkspace={selectedProject ?? undefined}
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
