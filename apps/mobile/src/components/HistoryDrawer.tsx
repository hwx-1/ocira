import { useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Animated, Easing, FlatList, Modal, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ChevronRight, Search, Settings2, SquarePen, X } from "lucide-react-native";
import { formatRelativeTime } from "../lib/format";
import { useChat } from "../state/chat";
import { useDrawer } from "../state/drawer";
import { useSession } from "../state/session";
import { useTheme } from "../theme/ThemeProvider";
import { motion, pressScale, radius, spacing, typeScale } from "../theme/tokens";
import { CircleButton } from "./ChatChrome";
import { PressableScale, useReducedMotion } from "./ui";

/** 只负责快速切换。归档、搜索和管理共用 /chats，不再重复底部导航。 */
export function HistoryDrawer() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const panelWidth = Math.min(width * 0.86, 368 + insets.left);
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const { isOpen, closeDrawer } = useDrawer();
  const { session } = useSession();
  const { conversations, activeId, open, refresh, refreshing, error } = useChat();
  const [mounted, setMounted] = useState(isOpen);
  const pendingDestination = useRef<(() => void) | null>(null);
  const navigateAfterDismiss = () => {
    const navigate = pendingDestination.current;
    pendingDestination.current = null;
    navigate?.();
  };
  const slide = useRef(new Animated.Value(isOpen ? 1 : 0)).current;

  useEffect(() => {
    if (isOpen) void refresh();
  }, [isOpen, refresh]);

  useEffect(() => {
    if (isOpen) setMounted(true);
    if (reduced) {
      slide.setValue(isOpen ? 1 : 0);
      setMounted(isOpen);
      return;
    }
    const animation = Animated.timing(slide, {
      toValue: isOpen ? 1 : 0,
      duration: isOpen ? motion.base : motion.fast,
      easing: isOpen ? Easing.out(Easing.cubic) : Easing.in(Easing.cubic),
      useNativeDriver: true
    });
    animation.start(({ finished }) => {
      if (finished && !isOpen) setMounted(false);
    });
    return () => animation.stop();
  }, [isOpen, reduced, slide]);

  // On iOS the search field cannot take keyboard focus while the drawer's
  // native modal is still presented. Keep Modal mounted for its onDismiss.
  useEffect(() => {
    if (!mounted && Platform.OS !== "ios") navigateAfterDismiss();
  }, [mounted]);
  const leave = (navigate: () => void) => {
    if (!isOpen || pendingDestination.current) return;
    pendingDestination.current = navigate;
    closeDrawer();
  };

  const openConversation = (id: string | null) => {
    leave(() => {
      open(id);
      router.navigate("/(tabs)");
    });
  };
  const openHistory = (search = false) => {
    leave(() => router.push(search ? { pathname: "/chats", params: { search: "1" } } : "/chats"));
  };
  const displayName = session?.user.displayName || session?.user.email || "账号与设置";

  return (
    <Modal visible={mounted} transparent animationType="none" onRequestClose={closeDrawer} onDismiss={navigateAfterDismiss}>
      <View style={styles.root} pointerEvents={isOpen ? "auto" : "none"} onAccessibilityEscape={closeDrawer}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: theme.overlay, opacity: slide }]}>
          <Pressable accessible={false} style={StyleSheet.absoluteFill} onPress={closeDrawer} />
        </Animated.View>
        <Animated.View
          accessibilityViewIsModal
          style={[
            styles.panel,
            {
              width: panelWidth,
              backgroundColor: theme.bgSidebar,
              paddingLeft: spacing.l + insets.left,
              paddingTop: insets.top + spacing.s,
              paddingBottom: Math.max(insets.bottom, spacing.s),
              transform: [{ translateX: slide.interpolate({ inputRange: [0, 1], outputRange: [-panelWidth, 0] }) }]
            }
          ]}
        >
          <View style={styles.header}>
            <CircleButton flat icon={X} label="关闭侧栏" onPress={closeDrawer} />
            <Text accessibilityRole="header" style={[styles.heading, { color: theme.text }]}>最近对话</Text>
            <CircleButton flat icon={SquarePen} label="新建对话" onPress={() => openConversation(null)} />
          </View>
          <PressableScale
            accessibilityLabel="搜索对话"
            onPress={() => openHistory(true)}
            scaleTo={pressScale.subtle}
            style={[styles.search, { backgroundColor: theme.bgSubtle }]}
          >
            <Search size={17} color={theme.textSecondary} strokeWidth={1.8} />
            <Text style={[typeScale.callout, { color: theme.textSecondary }]}>搜索对话</Text>
          </PressableScale>
          <FlatList
            data={conversations.slice(0, 12)}
            extraData={activeId}
            keyExtractor={(item) => item.id}
            style={styles.root}
            showsVerticalScrollIndicator={false}
            renderItem={({ item }) => {
              const selected = item.id === activeId;
              const title = item.title || "新对话";
              return (
                <PressableScale
                  accessibilityLabel={title}
                  accessibilityState={{ selected }}
                  onPress={() => openConversation(item.id)}
                  scaleTo={pressScale.subtle}
                  style={(pressed) => [styles.row, { backgroundColor: selected || pressed ? theme.bgSubtle : "transparent" }]}
                >
                  <Text style={[styles.title, { color: theme.text, fontWeight: selected ? "600" : "400" }]} numberOfLines={1}>
                    {title}
                  </Text>
                  <Text style={[styles.time, { color: theme.textSecondary }]} numberOfLines={1}>
                    {formatRelativeTime(item.updatedAt)}
                  </Text>
                </PressableScale>
              );
            }}
            ListEmptyComponent={
              refreshing ? <ActivityIndicator color={theme.textSecondary} style={styles.empty} /> : (
                <Text style={[styles.empty, { color: theme.textSecondary }]}>
                  {error ? "暂时无法加载对话" : "还没有对话"}
                </Text>
              )
            }
            ListFooterComponent={
              <PressableScale
                accessibilityLabel="全部对话与归档"
                onPress={() => openHistory()}
                scaleTo={pressScale.subtle}
                style={styles.row}
              >
                <Text style={[styles.title, { color: theme.textSecondary }]}>全部对话与归档</Text>
                <ChevronRight size={16} color={theme.textSecondary} />
              </PressableScale>
            }
          />
          <PressableScale
            accessibilityLabel={`账号与设置：${displayName}`}
            onPress={() => leave(() => router.navigate("/(tabs)/settings"))}
            scaleTo={pressScale.subtle}
            style={styles.row}
          >
            <Settings2 size={19} color={theme.textSecondary} strokeWidth={1.8} />
            <Text style={[styles.title, { color: theme.text, fontWeight: "500" }]} numberOfLines={1}>
              {displayName}
            </Text>
          </PressableScale>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  panel: { flex: 1, paddingRight: spacing.l },
  header: { flexDirection: "row", alignItems: "center", minHeight: 48, marginBottom: spacing.s },
  heading: { ...typeScale.headline, flex: 1, textAlign: "center" },
  search: {
    flexDirection: "row", alignItems: "center", gap: spacing.s, minHeight: 44,
    borderRadius: radius.m, paddingHorizontal: spacing.m, marginBottom: spacing.m
  },
  row: {
    flexDirection: "row", alignItems: "center", minHeight: 48, gap: spacing.s,
    paddingVertical: spacing.s, paddingHorizontal: spacing.s, borderRadius: radius.s
  },
  title: { ...typeScale.callout, flex: 1 },
  time: { ...typeScale.caption, fontWeight: "400", maxWidth: "42%" },
  empty: { ...typeScale.footnote, paddingVertical: spacing.l, textAlign: "center" }
});
