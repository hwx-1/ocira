import { useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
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
import { TaskRow } from "@/components/TaskRow";
import { Appear, Banner, Button, EmptyState, Pill, Screen, Sheet } from "@/components/ui";
import { isTaskActive } from "@/lib/format";
import { useDrawer } from "@/state/drawer";
import { useRemote } from "@/state/remote";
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
  const { theme } = useTheme();
  const { openDrawer } = useDrawer();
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
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [resyncHint, setResyncHint] = useState(false);

  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [approvalSheetOpen, setApprovalSheetOpen] = useState(false);
  const [deviceSheetOpen, setDeviceSheetOpen] = useState(false);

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
    return base.filter((task) => task.workspacePath === selectedProject);
  }, [archivedTasks, filter, selectedProject, tasks]);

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
                label="发起新任务"
                onPress={() => setNewTaskOpen(true)}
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

            {projects.length > 0 ? (
              <>
                <SectionLabel>电脑项目</SectionLabel>
                {projects.map((project, idx) => {
                  const count = tasks.filter((t) => t.workspacePath === project.path).length;
                  const selected = selectedProject === project.path;
                  return (
                    <ListRow
                      key={project.path}
                      icon={Folder}
                      iconColor={selected ? theme.text : theme.textSecondary}
                      title={project.name}
                      subtitle={`${project.path} · ${count} 个会话`}
                      hideBorder={idx === projects.length - 1}
                      chevron={!selected}
                      right={selected ? <Check size={17} color={theme.text} strokeWidth={2.3} /> : undefined}
                      onPress={() => setSelectedProject((curr) => (curr === project.path ? null : project.path))}
                    />
                  );
                })}
              </>
            ) : null}

            <SectionLabel
              actionLabel={selectedProjectObj ? "显示全部项目" : undefined}
              onAction={selectedProjectObj ? () => setSelectedProject(null) : undefined}
            >
              {selectedProjectObj ? `会话 · ${selectedProjectObj.name}` : "会话"}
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
              visibleTasks.map((task, idx) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  approvals={approvals}
                  hideBorder={idx === visibleTasks.length - 1}
                  onPress={() => router.push({ pathname: "/task/[id]", params: { id: task.id } })}
                />
              ))
            )}
          </Appear>
        )}
      </ScrollView>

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
  hint: {
    ...typeScale.footnote,
    textAlign: "center",
    paddingVertical: spacing.l
  }
});
