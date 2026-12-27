import { Orbit } from "../components/OciraArt";
import { Compose, Talk } from "../components/OciraIcons";
import { useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Animated, Easing, FlatList, Modal, PanResponder, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ChevronRight, Search, Settings2, X } from "lucide-react-native";
import { formatRelativeTime } from "../lib/format";
import { useChat } from "../state/chat";
import { userAccountLabel } from "../account/login-flow";
import { useDrawer } from "../state/drawer";
import { useRemote } from "../state/remote";
import { useSession } from "../state/session";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, motion, pressScale, radius, spacing, typeScale } from "../theme/tokens";
import { CircleButton } from "../components/ChatChrome";
import { Appear, PressableScale, StatusDot, useReducedMotion } from "../components/ui";

/** 只负责快速切换。归档、搜索和管理共用 /chats，不再重复底部导航。 */
export function HistoryDrawer() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const panelWidth = Math.min(width * 0.84, 344 + insets.left);
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const { isOpen, closeDrawer } = useDrawer();
  const { session } = useSession();
  const { active, peerOnline, protocol } = useRemote();
  const { conversations, activeId, open, refresh, refreshing, error } = useChat();
  const [mounted, setMounted] = useState(isOpen);
  const pendingDestination = useRef<(() => void) | null>(null);
  const navigateAfterDismiss = () => {
    const navigate = pendingDestination.current;
    pendingDestination.current = null;
    navigate?.();
  };
  const slide = useRef(new Animated.Value(isOpen ? 1 : 0)).current;

  const swipe = useMemo(() => {
    const reset = () => {
      if (reduced) slide.setValue(1);
      else Animated.spring(slide, { toValue: 1, bounciness: 0, speed: 32, useNativeDriver: true }).start();
    };
    return PanResponder.create({
      onMoveShouldSetPanResponder: (_, g) => isOpen && g.dx < -12 && -g.dx > 1.5 * Math.abs(g.dy),
      onPanResponderMove: (_, g) => {
        if (!reduced) slide.setValue(Math.max(0, Math.min(1, 1 + g.dx / panelWidth)));
      },
      onPanResponderRelease: (_, g) => {
        if (g.dx < -panelWidth * .28 || (g.dx < -40 && g.vx < -.75)) closeDrawer();
        else reset();
      },
      onPanResponderTerminate: reset
    });
  }, [isOpen, closeDrawer, panelWidth, reduced, slide]);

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
  const email = userAccountLabel(session?.user);
  const displayName = session?.user.displayName || (session?.user.email ? session.user.email.split("@")[0] : email) || "账号与设置";

  return (
    <Modal visible={mounted} transparent animationType="none" onRequestClose={closeDrawer} onDismiss={navigateAfterDismiss}>
      <View style={styles.root} pointerEvents={isOpen ? "auto" : "none"} onAccessibilityEscape={closeDrawer}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: theme.overlay, opacity: slide }]}>
          <Pressable accessible={false} style={StyleSheet.absoluteFill} onPress={closeDrawer} />
        </Animated.View>
        <Animated.View
          {...swipe.panHandlers}
          accessibilityViewIsModal
          style={[
            styles.panel,
            {
              width: panelWidth,
              ...(Platform.OS === "ios" && {
                borderTopRightRadius: 32, borderBottomRightRadius: 32, borderCurve: "continuous", overflow: "hidden"
              }),
              backgroundColor: theme.bgSidebar,
              borderRightColor: theme.border,
              paddingLeft: spacing.l + insets.left,
              paddingTop: insets.top + spacing.s,
              paddingBottom: Math.max(insets.bottom, spacing.s),
              transform: [{ translateX: slide.interpolate({ inputRange: [0, 1], outputRange: [-panelWidth, 0] }) }]
            }
          ]}
        >
          <View style={styles.header}>
            <Appear key={String(isOpen)} offset={-6} style={styles.brand}>
              <Orbit size={42} />
              <Text accessibilityRole="header" style={[styles.heading, { color: theme.text }]}>对话</Text>
            </Appear>
            <View style={styles.headerActions}>
              <CircleButton flat icon={Compose} label="新建对话" onPress={() => openConversation(null)} />
              <CircleButton flat icon={X} label="关闭侧栏" onPress={closeDrawer} />
            </View>
          </View>

          <PressableScale
            accessibilityLabel="搜索对话"
            onPress={() => openHistory(true)}
            scaleTo={pressScale.subtle}
            style={[styles.search, { backgroundColor: theme.bgElevated, borderColor: theme.border }]}
          >
            <Search size={16} color={theme.textSecondary} strokeWidth={1.8} />
            <Text style={[typeScale.callout, { color: theme.textSecondary }]}>搜索对话</Text>
          </PressableScale>

          {active ? (
            <PressableScale
              accessibilityLabel={`桌面设备 ${active.hostName}，${peerOnline ? "在线" : "离线"}`}
              onPress={() => leave(() => router.navigate("/(tabs)/tasks"))}
              scaleTo={pressScale.subtle}
              style={[styles.deviceBadge, { backgroundColor: theme.accentSoft, borderColor: theme.border }]}
            >
              <StatusDot color={peerOnline ? theme.green : theme.textTertiary} pulse={peerOnline} size={7} />
              <Text style={[styles.deviceName, { color: theme.text }]} numberOfLines={1}>{active.hostName}</Text>
              <Text style={[styles.deviceProto, { color: theme.textTertiary }]}>
                {peerOnline ? `E2EE v${protocol}` : "离线"}
              </Text>
            </PressableScale>
          ) : null}

          <Text style={[styles.sectionHint, { color: theme.textTertiary }]}>最近对话</Text>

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
                  style={(pressed) => [
                    styles.row,
                    { backgroundColor: selected ? theme.accentSoft : pressed ? theme.bgHover : "transparent" }
                  ]}
                >
                  <Talk size={18} color={selected ? theme.accent : theme.textSecondary} />
                  <Text style={[styles.title, { color: theme.text, fontWeight: selected ? "600" : "400" }]} numberOfLines={1}>
                    {title}
                  </Text>
                  <Text style={[styles.time, { color: theme.textTertiary }]} numberOfLines={1}>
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
                style={[styles.footerLink, { borderTopColor: theme.border }]}
              >
                <Text style={[styles.title, { color: theme.textSecondary }]}>全部对话与归档</Text>
                <ChevronRight size={16} color={theme.textTertiary} />
              </PressableScale>
            }
          />

          <PressableScale
            accessibilityLabel={`账号与设置：${displayName}`}
            onPress={() => leave(() => router.navigate("/(tabs)/settings"))}
            scaleTo={pressScale.subtle}
            style={[styles.accountRow, { borderTopColor: theme.border }]}
          >
            <View style={[styles.avatar, { backgroundColor: theme.accent }]}>
              <Text style={[styles.avatarInitial, { color: theme.accentContrast }]}>
                {Array.from(displayName)[0]?.toUpperCase() || "O"}
              </Text>
            </View>
            <View style={styles.accountCopy}>
              <Text style={[styles.accountName, { color: theme.text }]} numberOfLines={1}>{displayName}</Text>
              {email ? <Text style={[styles.accountEmail, { color: theme.textTertiary }]} numberOfLines={1}>{email}</Text> : null}
            </View>
            <Settings2 size={18} color={theme.textSecondary} strokeWidth={1.8} />
          </PressableScale>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  panel: {
    flex: 1,
    paddingRight: spacing.l,
    borderTopRightRadius: 28, borderBottomRightRadius: 28, overflow: "hidden",
    borderRightWidth: StyleSheet.hairlineWidth
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 48,
    marginBottom: spacing.s
  },
  brand: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s
  },
  heading: { ...typeScale.title },
  headerActions: {
    flexDirection: "row",
    alignItems: "center"
  },
  search: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    minHeight: 48,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    marginBottom: spacing.s
  },
  deviceBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    paddingHorizontal: spacing.m,
    paddingVertical: 9,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: spacing.m
  },
  deviceName: {
    ...typeScale.footnote,
    fontWeight: "600",
    flex: 1
  },
  deviceProto: {
    fontFamily: monoFont,
    fontSize: 11
  },
  sectionHint: {
    ...typeScale.caption,
    paddingHorizontal: spacing.s,
    marginBottom: spacing.xs
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    gap: spacing.s,
    paddingVertical: spacing.s,
    paddingHorizontal: spacing.s,
    borderRadius: radius.s,
    marginBottom: 2
  },
  title: { ...typeScale.callout, flex: 1 },
  time: { ...typeScale.caption, fontWeight: "400", maxWidth: "42%", fontVariant: ["tabular-nums"] },
  empty: { ...typeScale.footnote, paddingVertical: spacing.l, textAlign: "center" },
  footerLink: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 46,
    gap: spacing.s,
    marginTop: spacing.s,
    paddingTop: spacing.s,
    paddingHorizontal: spacing.s,
    borderTopWidth: StyleSheet.hairlineWidth
  },
  accountRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    minHeight: 56,
    paddingTop: spacing.m,
    paddingHorizontal: spacing.xs,
    borderTopWidth: StyleSheet.hairlineWidth
  },
  avatar: {
    width: 34,
    height: 34,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  avatarInitial: {
    fontSize: 14,
    fontWeight: "700"
  },
  accountCopy: {
    flex: 1,
    minWidth: 0
  },
  accountName: {
    ...typeScale.callout,
    fontWeight: "600"
  },
  accountEmail: {
    ...typeScale.caption,
    fontWeight: "400"
  }
});
