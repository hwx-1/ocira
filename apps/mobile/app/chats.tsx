import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Animated,
  FlatList,
  Keyboard,
  PanResponder,
  Platform,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  Archive, ArchiveRestore, MessageSquare, MoreHorizontal, Pencil, Search, Trash2, X
} from "lucide-react-native";
import { Compose, Talk } from "@/components/OciraIcons";
import { CircleButton, ListRow, TopBar } from "@/components/ChatChrome";
import { Banner, Button, EmptyState, Field, PressableScale, Screen, Segmented, Sheet, useReducedMotion } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import type { CloudConversationSummary } from "@/lib/types";
import { useChat } from "@/state/chat";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { motion, pressScale, spacing, typeScale } from "@/theme/tokens";

const DELETE_WIDTH = 80;
type Action = "manage" | "rename" | "delete";
type Selection = { item: CloudConversationSummary; action: Action };

/** Swipe only reveals an action. Tapping it and menu deletion use the same confirmation. */
function SwipeRow({ children, onDelete, expanded, onExpand }: {
  children: ReactNode;
  onDelete: () => void;
  expanded: boolean;
  onExpand: (open: boolean) => void;
}) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const translation = useRef(new Animated.Value(0)).current;
  const origin = useRef(0);
  const settle = useCallback((open: boolean) => {
    const toValue = open ? -DELETE_WIDTH : 0;
    if (reduced) translation.setValue(toValue);
    else Animated.timing(translation, { toValue, useNativeDriver: true, duration: motion.fast }).start();
  }, [reduced, translation]);

  useEffect(() => {
    settle(expanded);
    return () => translation.stopAnimation();
  }, [expanded, settle, translation]);

  const responder = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_, gesture) =>
      (gesture.dx < -10 || (expanded && gesture.dx > 10)) && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5,
    onPanResponderGrant: () => {
      translation.stopAnimation((value) => { origin.current = value; });
    },
    onPanResponderMove: (_, gesture) => {
      translation.setValue(Math.min(0, Math.max(-DELETE_WIDTH, origin.current + gesture.dx)));
    },
    onPanResponderRelease: (_, gesture) => {
      const open = origin.current + gesture.dx < -DELETE_WIDTH / 2;
      if (open === expanded) settle(open);
      else onExpand(open);
    },
    onPanResponderTerminate: () => settle(expanded)
  }), [expanded, onExpand, settle, translation]);

  return (
    <View style={styles.swipeWrap}>
      <PressableScale
        accessibilityLabel="删除对话"
        accessibilityElementsHidden={!expanded}
        importantForAccessibility={expanded ? "yes" : "no-hide-descendants"}
        disabled={!expanded}
        onPress={onDelete}
        scaleTo={pressScale.subtle}
        containerStyle={styles.deleteAction}
        style={[styles.deleteLabel, { backgroundColor: theme.red }]}
      >
        <Trash2 size={18} color="#ffffff" strokeWidth={2} />
        <Text style={styles.deleteText}>删除</Text>
      </PressableScale>
      <Animated.View style={{ transform: [{ translateX: translation }] }} {...responder.panHandlers}>
        {children}
      </Animated.View>
    </View>
  );
}

export default function ChatsScreen() {
  const router = useRouter();
  const { search } = useLocalSearchParams<{ search?: string }>();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { api } = useSession();
  const {
    conversations, archivedConversations, refreshing, refreshingArchived, loadingMore, loadingMoreArchived,
    hasMore, archivedHasMore, error, clearError, refresh, loadMore, setArchived: archiveConversation, remove, open
  } = useChat();

  const [archived, setArchived] = useState(false);
  const [query, setQuery] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const pending = useRef(false);
  const items = archived ? archivedConversations : conversations;
  const isRefreshing = archived ? refreshingArchived : refreshing;
  const isLoadingMore = archived ? loadingMoreArchived : loadingMore;
  const pageHasMore = archived ? archivedHasMore : hasMore;
  const keyword = query.trim().toLowerCase();
  const filtered = useMemo(() => keyword ? items.filter((item) =>
    [item.title, item.preview, item.deviceName].some((text) => text?.toLowerCase().includes(keyword))
  ) : items, [items, keyword]);

  useEffect(() => {
    void refresh(archived);
  }, [archived, refresh]);

  const openConversation = (id: string | null) => {
    Keyboard.dismiss();
    open(id);
    // /chats can be opened from the drawer on any tab or as a deep link.
    router.dismissTo("/(tabs)");
  };
  const select = (item: CloudConversationSummary, action: Action) => {
    if (pending.current || isRefreshing || isLoadingMore) return;
    Keyboard.dismiss();
    setExpandedId(null);
    setMutationError(null);
    setTitleDraft(item.title || "");
    setSelection({ item, action });
    setSheetOpen(true);
  };
  const dismiss = () => {
    if (pending.current) return;
    Keyboard.dismiss();
    setSheetOpen(false);
    setMutationError(null);
  };
  const mutate = async (action: "rename" | "delete" | "archive") => {
    if (!sheetOpen || !selection || pending.current || (action === "rename" && (!titleDraft.trim() || titleDraft.trim() === selection.item.title))) return;
    const { item } = selection;
    pending.current = true;
    setBusy(true);
    setMutationError(null);
    try {
      if (action === "delete") await remove(item.id);
      else if (action === "archive") await archiveConversation(item.id, !archived);
      else {
        await api.renameConversation(item.id, titleDraft.trim());
        void refresh(archived);
      }
      Keyboard.dismiss();
      setSheetOpen(false);
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const showMore = () => {
    if (pageHasMore && !isLoadingMore && !isRefreshing && !sheetOpen) void loadMore(archived);
  };
  const renderItem = ({ item }: { item: CloudConversationSummary }) => {
    const expanded = expandedId === item.id;
    const title = item.title || "新对话";
    return (
      <SwipeRow
        expanded={expanded}
        onExpand={(show) => setExpandedId(show ? item.id : null)}
        onDelete={() => select(item, "delete")}
      >
        <View style={[styles.row, { backgroundColor: Platform.OS === "ios" ? theme.bgElevated : theme.bg, borderBottomColor: theme.border }]}>
          <PressableScale
            accessibilityLabel={`${title}，${item.deviceName || "云端"}，${formatRelativeTime(item.updatedAt)}`}
            onPress={() => expandedId ? setExpandedId(null) : openConversation(item.id)}
            onLongPress={() => select(item, "manage")}
            scaleTo={pressScale.subtle}
            containerStyle={styles.flex}
            style={styles.summary}
          >
            <View style={[styles.chatIcon, { backgroundColor: archived ? theme.amberBg : theme.accentSoft }]}>
              {archived ? <Archive size={21} color={theme.amber} /> : <Talk size={22} color={theme.accent} />}
            </View>
            <View style={styles.flex}>
              <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>{title}</Text>
              <Text style={[styles.preview, { color: theme.textSecondary }]} numberOfLines={1}>
                {item.deviceName || "云端"} · {item.preview || "空会话"}
              </Text>
            </View>
            <Text style={[styles.meta, { color: theme.textSecondary }]} numberOfLines={1}>
              {formatRelativeTime(item.updatedAt)}
            </Text>
          </PressableScale>
          <PressableScale
            accessibilityLabel={`管理对话：${title}`}
            disabled={isRefreshing || isLoadingMore}
            scaleTo={pressScale.strong}
            onPress={() => select(item, "manage")}
            style={[styles.moreButton, { opacity: isRefreshing || isLoadingMore ? 0.45 : 1 }]}
          >
            <MoreHorizontal size={19} color={theme.textSecondary} />
          </PressableScale>
        </View>
      </SwipeRow>
    );
  };

  return (
    <Screen>
      <TopBar
        title="对话历史"
        subtitle={keyword ? `已加载记录中匹配 ${filtered.length} 条` : `${archived ? "已归档" : "最近对话"} · ${items.length}${pageHasMore ? "+" : ""} 条`}
        onBack={() => router.canGoBack() ? router.back() : router.replace("/(tabs)")}
        right={<CircleButton icon={Compose} label="新建对话" onPress={() => openConversation(null)} />}
      />
      <View style={styles.controls}>
        <View style={styles.search}>
          <Field
            accessibilityLabel="搜索对话标题、摘要或设备"
            icon={Search}
            autoFocus={search === "1"}
            value={query}
            onChangeText={(value) => { setExpandedId(null); setQuery(value); }}
            placeholder="搜索标题、摘要或设备"
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            style={query ? styles.withClear : undefined}
          />
          {query ? (
            <PressableScale
              accessibilityLabel="清除搜索"
              onPress={() => { setExpandedId(null); setQuery(""); }}
              containerStyle={styles.clear}
              style={styles.moreButton}
            >
              <X size={17} color={theme.textSecondary} />
            </PressableScale>
          ) : null}
        </View>
        <Segmented
          options={[{ value: "active" as const, label: "未归档" }, { value: "archived" as const, label: "已归档" }]}
          value={archived ? "archived" : "active"}
          onChange={(value) => { setExpandedId(null); setArchived(value === "archived"); }}
        />
        {error ? <Banner text={error} tone="red" onDismiss={clearError} /> : null}
      </View>
      <FlatList
        key={archived ? "archived" : "active"}
        data={filtered}
        extraData={expandedId}
        keyExtractor={(item) => item.id}
        renderItem={renderItem}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        automaticallyAdjustKeyboardInsets
        onScrollBeginDrag={() => setExpandedId(null)}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.l }]}
        onEndReached={keyword ? undefined : showMore}
        onEndReachedThreshold={0.35}
        refreshControl={
          <RefreshControl refreshing={isRefreshing} onRefresh={() => void refresh(archived)} tintColor={theme.textSecondary} />
        }
        ListFooterComponent={
          isLoadingMore ? <ActivityIndicator color={theme.textSecondary} style={styles.footerLoading} /> :
            keyword && pageHasMore ? (
              <Button label="继续搜索更早的对话" variant="ghost" disabled={isRefreshing} onPress={showMore} />
            ) : undefined
        }
        ListEmptyComponent={
          isRefreshing || error ? undefined : (
            <EmptyState
              icon={keyword ? Search : archived ? Archive : MessageSquare}
              title={keyword ? pageHasMore ? "当前记录中没有匹配项" : "没有匹配的对话" : archived ? "还没有归档对话" : "还没有云端对话"}
              subtitle={keyword ? "试试其他关键词。" : archived ? "归档后可以随时恢复。" : "新建对话，或在桌面端开启历史同步。"}
            />
          )
        }
      />
      <Sheet art={selection?.action === "delete" ? "warning" : selection?.action === "rename" ? "edit" : "chat"} centered={selection?.action === "delete"}
        onBack={selection?.action === "rename" ? () => select(selection.item, "manage") : undefined}
        visible={sheetOpen}
        dismissible={!busy}
        onClose={dismiss}
        title={selection?.action === "delete" ? "删除对话？" : selection?.action === "rename" ? "重命名" : "管理对话"}
      >
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheetBody}>
          {mutationError ? <Banner text={mutationError} tone="red" /> : null}
          {selection?.action === "rename" ? (
            <>
              <Field
                label="对话标题"
                accessibilityLabel="对话标题"
                value={titleDraft}
                onChangeText={setTitleDraft}
                editable={!busy}
                maxLength={120}
                autoFocus
                returnKeyType="done"
                onSubmitEditing={() => void mutate("rename")}
              />
              <View style={styles.sheetActions}>
                <Button label="取消" variant="ghost" disabled={busy} onPress={dismiss} style={styles.flex} />
                <Button
                  label="保存"
                  loading={busy}
                  disabled={!titleDraft.trim() || titleDraft.trim() === selection.item.title}
                  onPress={() => void mutate("rename")}
                  style={styles.flex}
                />
              </View>
            </>
          ) : selection?.action === "delete" ? (
            <>
              <Text style={[typeScale.body, { color: theme.text }]}>
                “{selection.item.title || "新对话"}”和其中的所有消息都将从云端永久删除，无法恢复。
              </Text>
              <View style={styles.sheetActions}>
                <Button label="取消" variant="ghost" disabled={busy} onPress={dismiss} style={styles.flex} />
                <Button label="删除" variant="danger" loading={busy} onPress={() => void mutate("delete")} style={styles.flex} />
              </View>
            </>
          ) : selection ? (
            <>
              <Text numberOfLines={2} style={[typeScale.footnote, { color: theme.textSecondary }]}>{selection.item.title || "新对话"}</Text>
              <ListRow icon={Pencil} title="重命名" hideBorder disabled={busy} onPress={() => select(selection.item, "rename")} />
              <ListRow
                icon={archived ? ArchiveRestore : Archive}
                title={archived ? "恢复对话" : "归档对话"}
                hideBorder
                disabled={busy}
                right={busy ? <ActivityIndicator color={theme.textSecondary} /> : undefined}
                onPress={() => void mutate("archive")}
              />
              <ListRow icon={Trash2} title="删除对话" hideBorder disabled={busy} destructive onPress={() => select(selection.item, "delete")} />
            </>
          ) : null}
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  controls: { paddingHorizontal: spacing.l, paddingVertical: spacing.s, gap: spacing.m },
  search: { justifyContent: "center" },
  withClear: { paddingRight: 44 },
  clear: { position: "absolute", right: 0 },
  content: { paddingHorizontal: spacing.l, paddingTop: spacing.xs, flexGrow: 1 },
  swipeWrap: { ...(Platform.OS === "ios" && { marginBottom: 7, borderCurve: "continuous" }), overflow: "hidden", borderRadius: 14 },
  deleteAction: { position: "absolute", right: 0, top: 0, bottom: 0, width: DELETE_WIDTH },
  deleteLabel: { flex: 1, alignItems: "center", justifyContent: "center", gap: 4 },
  deleteText: { color: "#ffffff", fontSize: 11, fontWeight: "600" },
  row: { flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth },
  chatIcon: { width: 38, height: 38, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  summary: { flexDirection: "row", alignItems: "center", gap: spacing.m, paddingVertical: 16 },
  title: { ...typeScale.body, fontWeight: "600" },
  preview: { ...typeScale.footnote, marginTop: 2 },
  meta: { ...typeScale.caption, fontWeight: "400", maxWidth: "36%" },
  moreButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  footerLoading: { paddingVertical: spacing.m },
  sheetBody: { paddingHorizontal: spacing.l, paddingBottom: spacing.l, gap: spacing.s },
  sheetActions: { flexDirection: "row", gap: spacing.s, marginTop: spacing.s }
});
