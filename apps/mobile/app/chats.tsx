import { useCallback, useEffect, useMemo, useRef } from "react";
import { Alert, Animated, FlatList, PanResponder, RefreshControl, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { MessageSquare, SquarePen, Trash2 } from "lucide-react-native";
import { CircleButton, TopBar } from "@/components/ChatChrome";
import { Appear, EmptyState, PressableScale, Screen } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import type { ChatConversationSummary } from "@/lib/types";
import { useChat } from "@/state/chat";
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
  const { conversations, refreshing, refresh, remove, open } = useChat();

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleOpen = useCallback(
    (conversation: ChatConversationSummary) => {
      open(conversation.id);
      router.back();
    },
    [open, router]
  );

  const handleDelete = useCallback(
    (conversation: ChatConversationSummary) => {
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

  const renderItem = ({ item }: { item: ChatConversationSummary }) => (
    <SwipeRow onDelete={() => handleDelete(item)}>
      <PressableScale
        accessibilityLabel={item.title}
        onPress={() => handleOpen(item)}
        scaleTo={pressScale.subtle}
        style={[styles.row, { backgroundColor: theme.bg, borderBottomColor: theme.border }]}
      >
        <View style={styles.flex}>
          <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
            {item.title}
          </Text>
          <Text style={[styles.preview, { color: theme.textTertiary }]} numberOfLines={1}>
            {item.preview || "空会话"}
          </Text>
        </View>
        <Text style={[styles.meta, { color: theme.textTertiary }]}>{formatRelativeTime(item.updatedAt)}</Text>
      </PressableScale>
    </SwipeRow>
  );

  return (
    <Screen>
      <TopBar
        title="对话历史"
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

      <FlatList
        data={conversations}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => <Appear offset={6}>{renderItem({ item })}</Appear>}
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={theme.textTertiary} />
        }
        ListEmptyComponent={
          <EmptyState icon={MessageSquare} title="还没有对话" subtitle="在「对话」页发第一条消息，会话会自动保存在账号下。" />
        }
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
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
  meta: { ...typeScale.caption, fontWeight: "400" }
});
