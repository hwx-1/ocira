import { useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Animated,
  Dimensions,
  Easing,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  Brain,
  Home,
  ListChecks,
  Search,
  SquarePen,
  Terminal,
  UserRound
} from "lucide-react-native";
import { formatRelativeTime } from "../lib/format";
import type { ChatConversationSummary } from "../lib/types";
import { useChat } from "../state/chat";
import { useDrawer } from "../state/drawer";
import { useSession } from "../state/session";
import { useTheme } from "../theme/ThemeProvider";
import { motion, pressScale, radius, spacing, typeScale } from "../theme/tokens";
import { CircleButton } from "./ChatChrome";
import { AppMark, Pill, PressableScale } from "./ui";

const DRAWER_WIDTH = Math.min(Dimensions.get("window").width * 0.82, 320);

/** ChatGPT 风格左侧历史与导航抽屉 */
export function HistoryDrawer() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { isOpen, closeDrawer } = useDrawer();
  const { session } = useSession();
  const { conversations, activeId, open, refresh } = useChat();

  const [mounted, setMounted] = useState(isOpen);
  const [query, setQuery] = useState("");
  const slide = useRef(new Animated.Value(isOpen ? 1 : 0)).current;

  useEffect(() => {
    if (isOpen) {
      setMounted(true);
      void refresh();
      Animated.timing(slide, {
        toValue: 1,
        duration: motion.base + 40,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true
      }).start();
    } else if (mounted) {
      Animated.timing(slide, {
        toValue: 0,
        duration: motion.fast + 40,
        easing: Easing.in(Easing.cubic),
        useNativeDriver: true
      }).start(({ finished }) => {
        if (finished) {
          setMounted(false);
          setQuery("");
        }
      });
    }
  }, [isOpen, mounted, refresh, slide]);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return conversations;
    return conversations.filter(
      (item) =>
        item.title.toLowerCase().includes(keyword) ||
        item.preview.toLowerCase().includes(keyword)
    );
  }, [conversations, query]);

  const handleOpenChat = (conversation: ChatConversationSummary) => {
    open(conversation.id);
    closeDrawer();
    router.navigate("/(tabs)");
  };

  const handleNewChat = () => {
    open(null);
    closeDrawer();
    router.navigate("/(tabs)");
  };

  const navigateTo = (href: "/(tabs)" | "/(tabs)/tasks" | "/(tabs)/terminals" | "/(tabs)/settings" | "/memories") => {
    closeDrawer();
    if (href === "/memories") router.push("/memories");
    else router.navigate(href);
  };

  if (!mounted) return null;

  const user = session?.user;
  const displayName = user?.displayName || user?.email.split("@")[0] || "未登录";
  const initial = (displayName || "O").charAt(0).toUpperCase();

  return (
    <Modal visible={mounted} transparent animationType="none" onRequestClose={closeDrawer}>
      <View style={styles.root}>
        <Animated.View style={[styles.backdrop, { backgroundColor: theme.overlay, opacity: slide }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={closeDrawer} />
        </Animated.View>

        <Animated.View
          style={[
            styles.panel,
            {
              width: DRAWER_WIDTH,
              backgroundColor: theme.bgSidebar,
              borderRightColor: theme.border,
              paddingTop: insets.top + spacing.m,
              paddingBottom: Math.max(insets.bottom, spacing.m),
              transform: [
                {
                  translateX: slide.interpolate({
                    inputRange: [0, 1],
                    outputRange: [-DRAWER_WIDTH, 0]
                  })
                }
              ]
            }
          ]}
        >
          <View style={styles.header}>
            <View style={styles.brand}>
              <AppMark size={30} />
              <Text style={[styles.brandName, { color: theme.text }]}>ocira</Text>
            </View>
            <CircleButton icon={SquarePen} label="新建对话" onPress={handleNewChat} />
          </View>

          <View style={[styles.searchBox, { backgroundColor: theme.bgSubtle }]}>
            <Search size={16} color={theme.textTertiary} strokeWidth={2} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="搜索对话"
              placeholderTextColor={theme.textTertiary}
              style={[styles.searchInput, { color: theme.text }]}
              returnKeyType="search"
            />
          </View>

          <Text style={[styles.sectionTitle, { color: theme.textTertiary }]}>最近对话</Text>

          <FlatList
            data={filtered}
            keyExtractor={(item) => item.id}
            style={styles.list}
            keyboardShouldPersistTaps="handled"
            renderItem={({ item }) => {
              const selected = item.id === activeId;
              return (
                <PressableScale
                  accessibilityLabel={item.title}
                  onPress={() => handleOpenChat(item)}
                  scaleTo={pressScale.subtle}
                  style={(pressed) => [
                    styles.chatItem,
                    {
                      borderBottomColor: theme.border,
                      backgroundColor: selected || pressed ? theme.bgSubtle : "transparent"
                    }
                  ]}
                >
                  <View style={styles.chatMain}>
                    <Text style={[styles.chatTitle, { color: theme.text }]} numberOfLines={1}>
                      {item.title || "新对话"}
                    </Text>
                    <Text style={[styles.chatDevice, { color: theme.textTertiary }]} numberOfLines={1}>
                      {item.deviceName || "云端"}
                    </Text>
                  </View>
                  <Text style={[styles.chatTime, { color: theme.textTertiary }]}>
                    {formatRelativeTime(item.updatedAt)}
                  </Text>
                </PressableScale>
              );
            }}
            ListEmptyComponent={
              <Text style={[styles.emptyText, { color: theme.textTertiary }]}>
                {query.trim() ? "没有匹配的对话" : "还没有对话记录"}
              </Text>
            }
          />

          <View style={[styles.navGroup, { borderTopColor: theme.border }]}>
            {[
              { icon: Home, label: "首页", href: "/(tabs)" as const },
              { icon: ListChecks, label: "任务", href: "/(tabs)/tasks" as const },
              { icon: Terminal, label: "终端", href: "/(tabs)/terminals" as const },
              { icon: Brain, label: "记忆管理", href: "/memories" as const },
              { icon: UserRound, label: "设置与账号", href: "/(tabs)/settings" as const }
            ].map((item) => {
              const Icon = item.icon;
              return (
                <PressableScale
                  key={item.label}
                  accessibilityLabel={item.label}
                  onPress={() => navigateTo(item.href)}
                  scaleTo={pressScale.subtle}
                  style={(pressed) => [styles.navItem, pressed ? { backgroundColor: theme.bgSubtle } : null]}
                >
                  <Icon size={18} color={theme.textSecondary} strokeWidth={1.8} />
                  <Text style={[styles.navLabel, { color: theme.text }]}>{item.label}</Text>
                </PressableScale>
              );
            })}
          </View>

          <PressableScale
            accessibilityLabel="账号与设置"
            onPress={() => navigateTo("/(tabs)/settings")}
            scaleTo={pressScale.subtle}
            style={[styles.footer, { borderTopColor: theme.border }]}
          >
            <View style={[styles.avatar, { backgroundColor: theme.accent }]}>
              <Text style={[styles.avatarText, { color: theme.accentContrast }]}>{initial}</Text>
            </View>
            <View style={styles.footerCopy}>
              <Text style={[styles.footerName, { color: theme.text }]} numberOfLines={1}>
                {displayName}
              </Text>
              <Text style={[styles.footerEmail, { color: theme.textTertiary }]} numberOfLines={1}>
                {user?.email ?? "点击登录"}
              </Text>
            </View>
            <Pill label="账号" tone="neutral" />
          </PressableScale>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  backdrop: { ...StyleSheet.absoluteFill },
  panel: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    borderRightWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.l
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: spacing.m
  },
  brand: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s
  },
  brandName: {
    fontSize: 20,
    fontWeight: "700",
    letterSpacing: -0.4
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    height: 40,
    borderRadius: radius.m,
    paddingHorizontal: spacing.m,
    marginBottom: spacing.m
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 0
  },
  sectionTitle: {
    ...typeScale.caption,
    fontWeight: "500",
    marginBottom: spacing.xs
  },
  list: {
    flex: 1
  },
  chatItem: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.s,
    paddingVertical: 12,
    paddingHorizontal: 6,
    borderRadius: radius.s,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  chatMain: {
    flex: 1,
    minWidth: 0,
    gap: 2
  },
  chatTitle: {
    ...typeScale.callout
  },
  chatDevice: {
    ...typeScale.caption,
    fontWeight: "400"
  },
  chatTime: {
    ...typeScale.caption,
    fontWeight: "400"
  },
  emptyText: {
    ...typeScale.footnote,
    paddingVertical: spacing.l,
    textAlign: "center"
  },
  navGroup: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: spacing.s,
    paddingBottom: spacing.s,
    gap: 2
  },
  navItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    paddingVertical: 10,
    paddingHorizontal: 6,
    borderRadius: radius.s
  },
  navLabel: {
    ...typeScale.callout,
    fontWeight: "500"
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: spacing.m
  },
  avatar: {
    width: 36,
    height: 36,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  avatarText: {
    fontSize: 15,
    fontWeight: "700"
  },
  footerCopy: {
    flex: 1,
    minWidth: 0
  },
  footerName: {
    ...typeScale.callout,
    fontWeight: "600"
  },
  footerEmail: {
    ...typeScale.caption,
    fontWeight: "400"
  }
});
