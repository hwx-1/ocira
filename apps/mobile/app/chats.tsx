import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Animated,
  FlatList,
  PanResponder,
  RefreshControl,
  StyleSheet,
  Text,
  View
} from "react-native";
import { useRouter } from "expo-router";
import {
  Archive,
  ArchiveRestore,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  SquarePen,
  Trash2
} from "lucide-react-native";
import { CircleButton, FilterChips, TopBar } from "@/components/ChatChrome";
import { Appear, Banner, Button, EmptyState, Field, PressableScale, Screen, Sheet } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import type { CloudConversationSummary } from "@/lib/types";
import { useChat } from "@/state/chat";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "@/theme/tokens";

const DELETE_WIDTH = 88;

/** 左滑露出删除按钮的行（PanResponder 只接管水平手势，不影响列表纵向滚动） */
function SwipeRow({
  children,
  onDelete
}: {
  children: React.ReactNode;
  onDelete: () => void;
}) {
  const { theme } = useTheme();
  const translateX = useRef(new Animated.Value(0)).current;
  const offsetRef = useRef(0);

  const responder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, gesture) =>
          Math.abs(gesture.dx) > 10 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.2,
        onPanResponderGrant: () => {
          translateX.stopAnimation((value) => {
            offsetRef.current = value;
          });
        },
        onPanResponderMove: (_, gesture) => {
          translateX.setValue(Math.min(0, Math.max(-DELETE_WIDTH, offsetRef.current + gesture.dx)));
        },
        onPanResponderRelease: (_, gesture) => {
          const opened = offsetRef.current + gesture.dx < -DELETE_WIDTH / 2;
          offsetRef.current = opened ? -DELETE_WIDTH : 0;
          Animated.spring(translateX, {
            toValue: offsetRef.current,
            useNativeDriver: true,
            bounciness: 0,
            speed: 22
          }).start();
        },
        onPanResponderTerminate: () => {
          Animated.spring(translateX, { toValue: offsetRef.current, useNativeDriver: true }).start();
        }
      }),
    [translateX]
  );

  return (
    <View style={styles.swipeWrap}>
      <PressableScale
        accessibilityLabel="删除对话"
        onPress={onDelete}
        scaleTo={pressScale.subtle}
        style={[styles.deleteAction, { backgroundColor: theme.red }]}
      >
        <Trash2 size={18} color="#ffffff" strokeWidth={2.2} />
        <Text style={styles.deleteText}>删除</Text>
      </PressableScale>
      <Animated.View style={{ transform: [{ translateX }] }} {...responder.panHandlers}>
        {children}
      </Animated.View>
    </View>
  );
}

export default function ChatsScreen() {
  const router = useRouter();
  const { theme } = useTheme();
  const { api } = useSession();
  const {
    conversations,
    archivedConversations,
    refreshing,
    refreshingArchived,
    loadingMore,
    loadingMoreArchived,
    hasMore,
    archivedHasMore,
    error,
    clearError,
    refresh,
    loadMore,
    setArchived: archiveConversation,
    remove,
    open
  } = useChat();

  const [archived, setArchived] = useState(false);
  const [managing, setManaging] = useState<CloudConversationSummary | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);

  const items = archived ? archivedConversations : conversations;
  const isRefreshing = archived ? refreshingArchived : refreshing;
  const isLoadingMore = archived ? loadingMoreArchived : loadingMore;
  const pageHasMore = archived ? archivedHasMore : hasMore;

  useEffect(() => {
    void refresh(archived);
  }, [archived, refresh]);

  const handleOpen = useCallback(
    (conversation: CloudConversationSummary) => {
      open(conversation.id);
      router.back();
    },
    [open, router]
  );

  const handleDelete = useCallback(
    (conversation: CloudConversationSummary) => {
      Alert.alert("删除对话", `「${conversation.title}」及其消息会从云端删除，无法恢复。`, [
        { text: "取消", style: "cancel" },
        {
          text: "删除",
          style: "destructive",
          onPress: () => {
            void remove(conversation.id).catch((err: unknown) => {
              Alert.alert("删除失败", err instanceof Error ? err.message : String(err));
            });
          }
        }
      ]);
    },
    [remove]
  );

  const handleArchive = useCallback(
    async (conversation: CloudConversationSummary, nextArchived: boolean) => {
      setBusy(true);
      setMutationError(null);
      try {
        await archiveConversation(conversation.id, nextArchived);
        setManaging(null);
      } catch (err) {
        setMutationError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [archiveConversation]
  );

  const openRename = (conversation: CloudConversationSummary) => {
    setTitleDraft(conversation.title || "");
    setMutationError(null);
    setRenameOpen(true);
  };

  const handleRename = async () => {
    const title = titleDraft.trim();
    if (!title || !managing) return;
    setBusy(true);
    setMutationError(null);
    try {
      await api.renameConversation(managing.id, title);
      setRenameOpen(false);
      setManaging(null);
      await refresh(archived);
    } catch (err) {
      // 失败时保留抽屉与输入，避免用户已编辑的标题被清空。
      setMutationError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const renderItem = ({ item }: { item: CloudConversationSummary }) => (
    <SwipeRow onDelete={() => handleDelete(item)}>
      <PressableScale
        accessibilityLabel={item.title}
        onPress={() => handleOpen(item)}
        scaleTo={pressScale.subtle}
        style={[styles.row, { backgroundColor: theme.bg, borderBottomColor: theme.border }]}
      >
        <View style={styles.flex}>
          <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
            {item.title || "新对话"}
          </Text>
          <Text style={[styles.preview, { color: theme.textTertiary }]} numberOfLines={1}>
            {item.deviceName || "云端"} · {item.preview || "空会话"}
          </Text>
        </View>
        <Text style={[styles.meta, { color: theme.textTertiary }]}>{formatRelativeTime(item.updatedAt)}</Text>
        <PressableScale
          accessibilityLabel={`管理对话：${item.title}`}
          hitSlop={8}
          scaleTo={pressScale.strong}
          onPress={() => {
            setMutationError(null);
            setManaging(item);
          }}
          style={styles.moreButton}
        >
          <MoreHorizontal size={18} color={theme.textSecondary} />
        </PressableScale>
      </PressableScale>
    </SwipeRow>
  );

  return (
    <Screen>
      <TopBar
        title="云端对话历史"
        onBack={() => router.back()}
        right={
          <CircleButton
            icon={SquarePen}
            label="新建对话"
            onPress={() => {
              open(null);
              router.back();
            }}
          />
        }
      />

      <View style={styles.filterWrap}>
        <FilterChips
          options={[
            { value: "active" as const, label: "全部对话" },
            { value: "archived" as const, label: "已归档" }
          ]}
          value={archived ? "archived" : "active"}
          onChange={(value) => setArchived(value === "archived")}
        />
      </View>

      {error ? (
        <View style={styles.bannerWrap}>
          <Banner text={error} tone="red" onDismiss={clearError} />
        </View>
      ) : null}

      <FlatList
        data={items}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => <Appear offset={6}>{renderItem({ item })}</Appear>}
        contentContainerStyle={styles.content}
        onEndReached={() => {
          if (pageHasMore && !isLoadingMore) void loadMore(archived);
        }}
        onEndReachedThreshold={0.35}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={() => void refresh(archived)}
            tintColor={theme.textTertiary}
          />
        }
        ListFooterComponent={
          isLoadingMore ? (
            <ActivityIndicator color={theme.textTertiary} style={styles.footerLoading} />
          ) : undefined
        }
        ListEmptyComponent={
          isRefreshing ? undefined : (
            <EmptyState
              icon={archived ? Archive : MessageSquare}
              title={archived ? "没有归档对话" : "还没有云端对话"}
              subtitle={
                archived
                  ? "归档的桌面上行会话和云端对话会显示在这里，可随时恢复。"
                  : "桌面端开启历史同步后，长会话与图片会出现在这里；也可以在「对话」页发第一条消息。"
              }
            />
          )
        }
      />

      <Sheet visible={Boolean(managing)} onClose={() => setManaging(null)} title="管理对话">
        <View style={styles.sheetBody}>
          {mutationError ? <Banner text={mutationError} tone="red" /> : null}
          {renameOpen && managing ? (
            <>
              <Field
                label="对话标题"
                value={titleDraft}
                onChangeText={setTitleDraft}
                maxLength={120}
                autoFocus
                onSubmitEditing={() => void handleRename()}
              />
              <View style={styles.sheetActions}>
                <Button
                  label="取消"
                  variant="ghost"
                  onPress={() => {
                    setRenameOpen(false);
                    setMutationError(null);
                  }}
                  style={styles.flex}
                />
                <Button
                  label="保存"
                  loading={busy}
                  disabled={!titleDraft.trim() || busy}
                  onPress={() => void handleRename()}
                  style={styles.flex}
                />
              </View>
            </>
          ) : (
            <>
              <Button
                label="重命名"
                icon={Pencil}
                variant="secondary"
                disabled={busy}
                onPress={() => managing && openRename(managing)}
              />
              <Button
                label={archived ? "恢复对话" : "归档对话"}
                icon={archived ? ArchiveRestore : Archive}
                variant="secondary"
                loading={busy}
                onPress={() => managing && void handleArchive(managing, !archived)}
              />
              <Button
                label="删除对话"
                icon={Trash2}
                variant="danger"
                disabled={busy}
                onPress={() => {
                  const target = managing;
                  setManaging(null);
                  if (target) handleDelete(target);
                }}
              />
            </>
          )}
        </View>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  filterWrap: { paddingHorizontal: spacing.l, paddingBottom: spacing.xs },
  bannerWrap: { paddingHorizontal: spacing.l, paddingBottom: spacing.xs },
  content: { paddingHorizontal: spacing.l, paddingVertical: spacing.m, gap: spacing.s, flexGrow: 1 },
  swipeWrap: { borderRadius: radius.m, overflow: "hidden" },
  deleteAction: {
    position: "absolute",
    right: 0,
    top: 0,
    bottom: 0,
    width: DELETE_WIDTH,
    alignItems: "center",
    justifyContent: "center",
    gap: 4
  },
  deleteText: { color: "#ffffff", fontSize: 11, fontWeight: "700" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: 14,
    paddingHorizontal: 2
  },
  title: { ...typeScale.body, fontWeight: "600" },
  preview: { ...typeScale.caption, fontWeight: "400", marginTop: 2 },
  meta: { ...typeScale.caption, fontWeight: "400" },
  moreButton: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
  footerLoading: { paddingVertical: spacing.m },
  sheetBody: { paddingHorizontal: spacing.l, paddingBottom: spacing.l, gap: spacing.m },
  sheetActions: { flexDirection: "row", gap: spacing.s }
});
